#!/usr/bin/env node
/**
 * BTC tx decoder (Node.js)
 * Usage: node decode-tx.js <raw_tx_hex>
 * Dependencies:
 *   npm i bitcoinjs-lib tiny-secp256k1
 * Notes:
 *   - 仅凭 tx 本身无法得出手续费；需要每个输入的前置 UTXO 金额（prevout value）。
 *   - 地址推断基于标准脚本：P2PKH / P2SH / P2WPKH / P2WSH / P2TR。
 */

import * as btc from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';
btc.initEccLib(ecc);

const NETWORK = btc.networks.bitcoin; // 主网；需要测试网可改为 btc.networks.testnet

function parseLocktime(n) {
    // < 500,000,000 => 代表区块高度，否则代表 Unix 时间戳（秒）
    if (n < 500000000) return { type: 'blockHeight', value: n };
    return {
        type: 'timestamp',
        value: n,
        iso8601: new Date(n * 1000).toISOString(),
    };
}

function decodeScriptType(output) {
    // 尝试用不同 payment 模板识别脚本类型与地址
    const out = { type: 'nonStandard', address: null };

    try {
        const p2tr = btc.payments.p2tr({ output, network: NETWORK });
        if (p2tr && p2tr.address) return { type: 'p2tr', address: p2tr.address };
    } catch { }

    try {
        const p2wpkh = btc.payments.p2wpkh({ output, network: NETWORK });
        if (p2wpkh && p2wpkh.address) return { type: 'p2wpkh', address: p2wpkh.address };
    } catch { }

    try {
        const p2wsh = btc.payments.p2wsh({ output, network: NETWORK });
        if (p2wsh && p2wsh.address) return { type: 'p2wsh', address: p2wsh.address };
    } catch { }

    try {
        const p2pkh = btc.payments.p2pkh({ output, network: NETWORK });
        if (p2pkh && p2pkh.address) return { type: 'p2pkh', address: p2pkh.address };
    } catch { }

    try {
        const p2sh = btc.payments.p2sh({ output, network: NETWORK });
        if (p2sh && p2sh.address) return { type: 'p2sh', address: p2sh.address };
    } catch { }

    return out;
}

function safeStringify(obj, space = 2) {
    return JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v), space);
}


function isLikelyRBF(sequence) {
    // BIP125 通常把 sequence < 0xfffffffe 视为 RBF 信号
    const MAX_FINAL = 0xffffffff;
    const RBF_CUTOFF = 0xfffffffe;
    if (sequence === MAX_FINAL) return false;      // final
    if (sequence < RBF_CUTOFF) return true;        // 明确 RBF
    return false;                                  // 0xfffffffe 常用于 CSV/锁定，相对时间锁而非 RBF
}

function formatWitness(witness) {
    if (!witness || witness.length === 0) return [];
    return witness.map((buf, i) => ({
        index: i,
        hex: buf.toString('hex'),
        len: buf.length,
    }));
}

function satoshiToBTC(sat) {
    return Number(sat) / 1e8;
}

function main() {
    const hex = process.argv[2];
    if (!hex || !/^[0-9a-fA-F]+$/.test(hex)) {
        console.error('请提供有效的 BTC 原始交易 hex：\n  node decode-tx.js <raw_tx_hex>');
        process.exit(1);
    }

    let tx;
    try {
        tx = btc.Transaction.fromHex(hex);
    } catch (e) {
        console.error('解析失败：', e.message);
        process.exit(1);
    }

    // 基本信息
    const version = tx.version;
    const locktimeRaw = tx.locktime;
    const locktime = parseLocktime(locktimeRaw);

    // 计算大小/权重/虚拟大小（vsize）
    const byteLength = tx.byteLength(); // 含见证或非见证序列化长度
    const weight = tx.weight();         // BIP141 权重
    const vsize = Math.ceil(weight / 4);

    // txid（基于非见证序列化）、提示：wtxid 需要基于见证序列化的双哈希
    const txid = tx.getId();

    // 解析输入
    const inputs = tx.ins.map((input, idx) => {
        const prevTxIdLE = Buffer.from(input.hash).reverse().toString('hex'); // 小端->大端
        const outIndex = input.index;
        const sequence = input.sequence >>> 0;

        // scriptSig
        const scriptSigHex = input.script ? Buffer.from(input.script).toString('hex') : '';

        // witness（若为隔离见证）
        const witness = formatWitness(input.witness);

        return {
            index: idx,
            prevout: {
                txid: prevTxIdLE,
                vout: outIndex,
            },
            sequence,
            rbfLikely: isLikelyRBF(sequence),
            scriptSigHex,
            witness,
        };
    });

    // 解析输出
    const outputs = tx.outs.map((out, idx) => {
        const value = out.value; // sat
        const scriptPubKeyHex = out.script.toString('hex');
        const typeGuess = decodeScriptType(out.script);

        return {
            index: idx,
            value_sats: value,
            value_btc: satoshiToBTC(value),
            scriptPubKeyHex,
            scriptType: typeGuess.type,
            address: typeGuess.address,
        };
    });

    const summary = {
        network: 'bitcoin mainnet',
        txid,
        version,
        size_bytes: byteLength,
        weight,
        vsize,
        locktime: locktime,
        vin_count: inputs.length,
        vout_count: outputs.length,
        // 提示：若要计算手续费与费率，需要每个输入对应的前置 UTXO 金额（prevout value）。
        // 你可以把 prevout 金额补齐后，用：
        //   fee = sum(input_prevout_values) - sum(outputs.value)
        //   feerate_sat_vb = fee / vsize
        inputs,
        outputs,
    };

    console.log(safeStringify(summary));
}

main();
