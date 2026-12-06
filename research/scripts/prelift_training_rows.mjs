/**
 * Idea 1 — Pre-Lift Training Rows with Layer 1 Deterministic Transforms.
 *
 * Applies Layer 1 deterministic lifting (string-array resolution + webcrack unflattening + AST
 * constant folding + safe control-flow normalization + deterministic JSX lifting with automatic
 * lowercase stub aliasing) to verified TRAIN rows BEFORE SFT/RL, gated by selection-pool
 * equivalence verification, so the model spends 0 gradient steps re-learning mechanical transforms.
 *
 *   node research/scripts/prelift_training_rows.mjs --rows DIR --output OUTDIR \
 *     [--unflatten] [--simplify] [--normalize-cf] [--lift-jsx] [--limit N]
 */
import fs from 'node:fs';
import path from 'node:path';
import {resolvePrompt} from '../benchmarks/source_project/resolve_prompt.mjs';
import {structureAgreement} from '../benchmarks/source_project/structure.mjs';

function argVal(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

export function preliftRow(row, options = {}) {
  if (row.split && row.split !== 'train') {
    throw Error(`Refusing to pre-lift non-train row (${row.id}, split=${row.split})`);
  }
  const origUser = row.user;
  const res = resolvePrompt(origUser, {
    check: options.check !== false,
    unflatten: Boolean(options.unflatten),
    unminify: Boolean(options.unminify),
    simplify: options.simplify !== false,
    normalizeCf: Boolean(options.normalizeCf),
    liftJsx: Boolean(options.liftJsx),
  });
  const origPrimary = origUser?.compiled_units?.find(u => u.primary)?.code || '';
  const newPrimary = res.user?.compiled_units?.find(u => u.primary)?.code || origPrimary;
  const authored = row.target?.source || row.authored_source || '';
  const lang = row.language || row.target?.language || 'js';
  const vsAuthBefore = authored ? structureAgreement(origPrimary, authored, {candidateLanguage: 'js', referenceLanguage: lang}) : null;
  const vsAuthAfter = authored ? structureAgreement(newPrimary, authored, {candidateLanguage: res.lift_jsx?.applied ? 'tsx' : 'js', referenceLanguage: lang}) : null;
  return {
    row: res.applied ? {
      ...row,
      user: res.user,
      prelifted: {
        applied: true,
        reason: res.reason,
        equivalence: res.equivalence,
        vs_auth_before: vsAuthBefore,
        vs_auth_after: vsAuthAfter,
      },
    } : row,
    applied: Boolean(res.applied),
    reason: res.reason,
    vsAuthBefore,
    vsAuthAfter,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rowsDir = argVal('--rows');
  const outDir = argVal('--output');
  const limit = Number(argVal('--limit', '0')) || 0;
  if (!rowsDir || !outDir) {
    console.error('Usage: prelift_training_rows.mjs --rows DIR --output OUTDIR [--unflatten] [--simplify] [--normalize-cf] [--lift-jsx] [--limit N]');
    process.exit(2);
  }
  const opts = {
    check: !process.argv.includes('--no-check'),
    unflatten: process.argv.includes('--unflatten'),
    unminify: process.argv.includes('--unminify'),
    simplify: !process.argv.includes('--no-simplify'),
    normalizeCf: process.argv.includes('--normalize-cf'),
    liftJsx: process.argv.includes('--lift-jsx'),
  };
  fs.mkdirSync(outDir, {recursive: true});
  const files = fs.readdirSync(rowsDir).filter(f => f.startsWith('rows-') && f.endsWith('.jsonl')).sort();
  let total = 0, applied = 0, beforeSum = 0, afterSum = 0, scored = 0;
  for (const fn of files) {
    const lines = fs.readFileSync(path.join(rowsDir, fn), 'utf8').split('\n').filter(Boolean);
    const outLines = [];
    for (const line of lines) {
      if (limit && total >= limit) break;
      const row = JSON.parse(line);
      if (row.split && row.split !== 'train') continue;
      total++;
      const r = preliftRow(row, opts);
      if (r.applied) {
        applied++;
        if (typeof r.vsAuthBefore === 'number' && typeof r.vsAuthAfter === 'number') {
          beforeSum += r.vsAuthBefore;
          afterSum += r.vsAuthAfter;
          scored++;
        }
      }
      outLines.push(JSON.stringify(r.row));
    }
    if (outLines.length) fs.writeFileSync(path.join(outDir, fn), outLines.join('\n') + '\n');
    if (limit && total >= limit) break;
  }
  console.log(JSON.stringify({
    total,
    applied,
    apply_rate: total ? +(applied / total).toFixed(4) : 0,
    mean_vs_auth_before: scored ? +(beforeSum / scored).toFixed(4) : null,
    mean_vs_auth_after: scored ? +(afterSum / scored).toFixed(4) : null,
  }));
}
