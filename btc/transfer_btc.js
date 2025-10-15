import * as bitcoin from 'bitcoinjs-lib';
import ECPairFactory from 'ecpair';
import * as ecc from 'tiny-secp256k1';
import axios from 'axios';

// 初始化 ECPair（签名工具）
bitcoin.initEccLib(ecc);
const ECPair = ECPairFactory(ecc);

// 选择网络（主网）
const network = bitcoin.networks.bitcoin;


import dotenv from 'dotenv';
dotenv.config();

// 从环境变量读取配置（优先使用 .env）
const senderAddress = process.env.SENDER_ADDRESS;
const senderPrivateKey = process.env.SENDER_PRIVATE_KEY;
const recipientAddress = process.env.RECIPIENT_ADDRESS;
const amountToSend = process.env.AMOUNT_TO_SEND ? BigInt(process.env.AMOUNT_TO_SEND) : undefined; // satoshis

// 基本校验
if (!senderAddress || !senderPrivateKey || !recipientAddress || typeof amountToSend === 'undefined') {
    console.error('Missing required environment variables. Please set SENDER_ADDRESS, SENDER_PRIVATE_KEY, RECIPIENT_ADDRESS and AMOUNT_TO_SEND in your .env');
    process.exit(1);
}


// 获取 UTXOs（未花费交易输出）
async function getUTXOs(address) {
    try {
        const response = await axios.get(`https://blockchain.info/unspent?active=${address}`);
        return response.data.unspent_outputs;
    } catch (error) {
        console.error('Error fetching UTXOs:', error.message || error);
        return [];
    }
}

// 获取原始交易 hex（用于 nonWitnessUtxo）
async function getRawTxHex(txid) {
    try {
        const res = await axios.get(`https://blockstream.info/api/tx/${txid}/hex`);
        return res.data;
    } catch (err) {
        console.warn('Failed to fetch raw tx hex from blockstream:', err.message || err);
        return null;
    }
}

function parseScriptPubKey(scriptBuffer) {
    // scriptBuffer 必须是 Buffer 类型
    const decoded = bitcoin.script.decompile(scriptBuffer);
    if (!decoded) {
        console.log('Unable to decode scriptPubKey');
        return;
    }

    let result = {};
    if (decoded[0] === bitcoin.opcodes.OP_DUP && decoded[1] === bitcoin.opcodes.OP_HASH160) {
        result.type = 'P2PKH (Pay-to-PubKey-Hash)';
        result.pubKeyHash = decoded[2].toString('hex'); // 将 Buffer 转为十六进制字符串
        result.condition = 'OP_DUP OP_HASH160 <PubKeyHash> OP_EQUALVERIFY OP_CHECKSIG';
    } else if (decoded[0] === bitcoin.opcodes.OP_0 && decoded[1] && decoded[1].length === 20) {
        result.type = 'P2WPKH (Pay-to-Witness-PubKey-Hash)';
        result.pubKeyHash = decoded[1].toString('hex'); // 将 Buffer 转为十六进制字符串
        result.condition = 'OP_0 <PubKeyHash>';
    } else if (decoded[0] === bitcoin.opcodes.OP_HASH160) {
        result.type = 'P2SH (Pay-to-Script-Hash)';
        result.scriptHash = decoded[1].toString('hex'); // 将 Buffer 转为十六进制字符串
        result.condition = 'OP_HASH160 <ScriptHash> OP_EQUAL';
    } else {
        result.type = 'Unknown';
        result.condition = decoded.map(op => bitcoin.opcodes[op] || op.toString('hex')).join(' ');
    }

    console.log('  scriptPubKey解析结果:', result);
}


// 创建并签署交易
async function createAndSendTransaction(senderAddress, senderPrivateKey, recipientAddress, amountToSend) {
    const utxos = await getUTXOs(senderAddress);
    if (!utxos || utxos.length === 0) {
        console.log('没有足够的UTXOs，无法进行转账');

        return;
    }

    const keyPair = ECPair.fromWIF(senderPrivateKey, network);
    console.log('UTXOs:', utxos);
    parseScriptPubKey(utxos[0].script ? Buffer.from(utxos[0].script, 'hex') : Buffer.alloc(0));
    let inputAmount = BigInt(0);
    const psbt = new bitcoin.Psbt({ network });
    psbt.setVersion(2);
    psbt.setLocktime(0);

    const utxo = utxos[0];
    inputAmount += BigInt(utxo.value);

    const txid = utxo.tx_hash_big_endian;
    const rawTxHex = await getRawTxHex(txid);

    if (rawTxHex) {
        // 非 witness 输入：需要传入整个前置交易的 raw hex
        psbt.addInput({
            hash: txid,
            index: utxo.tx_output_n,
            nonWitnessUtxo: Buffer.from(rawTxHex, 'hex'),
        });
    } else {
        // 如果无法获取 raw tx，可以尝试用 witnessUtxo（仅对 segwit 输出有效）
        psbt.addInput({
            hash: txid,
            index: utxo.tx_output_n,
            witnessUtxo: {
                script: Buffer.from(utxo.script, 'hex'),
                value: Number(utxo.value), // witnessUtxo.value should be a number (satoshis)
            },
        });
    }

    psbt.addOutput({
        script: bitcoin.address.toOutputScript(recipientAddress, network),
        value: amountToSend, // must be BigInt
    });

    psbt.addOutput({
        script: bitcoin.address.toOutputScript(senderAddress, network),
        value: inputAmount - amountToSend - BigInt(500), // 找零，减去手续费（假设1000聪）
    });

    // 签名并 finalise
    const validator = (
        pubkey,
        msghash,
        signature,
    ) => ECPair.fromPublicKey(pubkey, network).verify(msghash, signature);
    psbt.signInput(0, keyPair);
    try {
        for (let i = 0; i < psbt.inputCount; i++) {
            psbt.validateSignaturesOfInput(i, validator);
            console.log(`Input ${i} signature valid`);
        }

    } catch (e) {
        console.warn('Signature validation failed or not applicable:', e.message || e);
    }

    try {
        psbt.finalizeAllInputs();
    } catch (e) {
        console.error('Failed to finalize inputs:', e.message || e);
        return;
    }

    const txHex = psbt.extractTransaction().toHex();
    console.log('Raw transaction hex:', txHex);
    console.log(psbt.extractTransaction().toBuffer());


    const tx = bitcoin.Transaction.fromHex(txHex);


    // 遍历输入
    tx.ins.forEach((input, index) => {
        console.log(`Input #${index}:`);
        console.log('  txid (little endian):', Buffer.from(input.hash).reverse().toString('hex'));
        console.log('  vout:', input.index);
        console.log('  scriptSig:', input.script.toString('hex'));
        console.log('  sequence:', input.sequence);
    });

    // 遍历输出
    tx.outs.forEach((output, index) => {
        console.log(`Output #${index}:`);
        console.log('  value (satoshis):', output.value);
        console.log('  scriptPubKey:', output.script.toString('hex'));
        parseScriptPubKey(output.script);
        try {
            console.log('  address:', bitcoin.address.fromOutputScript(output.script, network));
        } catch (e) {
            console.log('  address: unknown (non-standard script)');
        }
    });

    console.log('scriptSig:', tx.ins[0].script.toString('hex'));
    console.log('witness:', tx.ins[0].witness.map(b => b.toString('hex')));

    // 广播（示例使用 blockstream API）
    // try {
    //     const resp = await axios.post('https://blockstream.info/api/tx', txHex, {
    //         headers: { 'Content-Type': 'text/plain' },
    //     });
    //     console.log('Broadcast result:', resp.data);
    // } catch (err) {
    //     console.error('Broadcast failed:', err.response?.data || err.message || err);
    // }
}

// 从命令行获取参数或使用 .env 提供的值（已在文件顶部读取）
createAndSendTransaction(senderAddress, senderPrivateKey, recipientAddress, amountToSend).catch(err => console.error('createAndSendTransaction failed:', err));