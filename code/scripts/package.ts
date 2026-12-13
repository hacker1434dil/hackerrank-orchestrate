import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const ROOT = process.cwd();

function addFileToZip(zip: JSZip, absPath: string, zipRelPath: string): void {
  const data = fs.readFileSync(absPath);
  zip.file(zipRelPath.replace(/\\/g, '/'), data);
}

function addDirectoryRecursive(
  zip: JSZip,
  absDir: string,
  zipPrefix: string,
  shouldInclude: (relFromDir: string, absPath: string) => boolean
): number {
  if (!fs.existsSync(absDir)) return 0;
  let count = 0;

  const walk = (currentAbs: string, currentRel: string): void => {
    const entries = fs.readdirSync(currentAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const nextAbs = path.join(currentAbs, entry.name);
      const nextRel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.cache' || entry.name === '.git' || entry.name === 'dist') {
          continue;
        }
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        if (shouldInclude(nextRel, nextAbs)) {
          addFileToZip(zip, nextAbs, zipPrefix ? `${zipPrefix}/${nextRel}` : nextRel);
          count++;
        }
      }
    }
  };

  walk(absDir, '');
  return count;
}

async function buildCodeZip(): Promise<void> {
  const zip = new JSZip();
  let filesAdded = 0;

  const rootFiles = ['package.json', 'package-lock.json', 'tsconfig.json', '.env.example', 'server.ts'];
  for (const rf of rootFiles) {
    const abs = path.join(ROOT, rf);
    if (fs.existsSync(abs)) {
      addFileToZip(zip, abs, rf);
      filesAdded++;
    }
  }

  filesAdded += addDirectoryRecursive(zip, path.join(ROOT, 'code'), 'code', (rel) => {
    if (rel.includes('.cache')) return false;
    if (rel.endsWith('.pyc') || rel.endsWith('.zip') || rel.endsWith('.env')) return false;
    return true;
  });

  const outPath = path.join(ROOT, 'code.zip');
  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  fs.writeFileSync(outPath, buf);

  console.log(`Built code.zip (${filesAdded} files, ${(buf.length / 1024).toFixed(1)} KB)`);
  console.log('Excluded: node_modules/, .cache/, dataset/, .env, .git/, output.csv, *.zip');

  const evalMd = path.join(ROOT, 'code', 'evaluation', 'evaluation.md');
  const usageMd = path.join(ROOT, 'code', 'evaluation', 'usage_report.md');
  const tracesDir = path.join(ROOT, 'code', 'evaluation', 'traces');
  const traceCount = fs.existsSync(tracesDir)
    ? fs.readdirSync(tracesDir).filter((f) => f.endsWith('.json')).length
    : 0;

  if (!fs.existsSync(evalMd) || fs.statSync(evalMd).size === 0) {
    console.warn('Warning: code/evaluation/evaluation.md is currently empty (run `npm run evaluate` after generating output.csv).');
  }
  if (!fs.existsSync(usageMd) || fs.statSync(usageMd).size === 0) {
    console.warn('Warning: code/evaluation/usage_report.md is currently empty (generated automatically by full `npm run agent` run).');
  }
  if (traceCount < 500) {
    console.warn(`Warning: code/evaluation/traces/ currently has ${traceCount}/500 scored trace files.`);
  }
}

async function buildTranscriptZipsIfReady(): Promise<void> {
  const logPath = path.join(ROOT, 'log.txt');
  const agentTraceDir = path.join(ROOT, 'agent-trace');
  const agentTraceZipPath = path.join(ROOT, 'agent-trace.zip');

  if (fs.existsSync(agentTraceDir)) {
    const traceZip = new JSZip();
    const count = addDirectoryRecursive(traceZip, agentTraceDir, 'agent-trace', () => true);
    if (count > 0) {
      const buf = await traceZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      fs.writeFileSync(agentTraceZipPath, buf);
      console.log(`Built agent-trace.zip (${count} files).`);
    }
  }

  if (fs.existsSync(logPath) && fs.existsSync(agentTraceZipPath)) {
    const outerZip = new JSZip();
    addFileToZip(outerZip, logPath, 'log.txt');
    addFileToZip(outerZip, agentTraceZipPath, 'agent-trace.zip');
    const buf = await outerZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    fs.writeFileSync(path.join(ROOT, 'chat_transcript.zip'), buf);
    console.log('Built chat_transcript.zip with log.txt and agent-trace.zip.');
  } else {
    console.log('Note: chat_transcript.zip skipped until both log.txt and agent-trace.zip exist.');
  }
}

async function main(): Promise<void> {
  await buildCodeZip();
  await buildTranscriptZipsIfReady();
}

main().catch((err) => {
  console.error('Packaging failed:', err);
  process.exitCode = 1;
});
