#!/usr/bin/env node
/**
 * Typecheck da função serverless com as MESMAS regras do builder @vercel/node (Issue #41).
 *
 * O @vercel/node (v34) lê o tsconfig mais próximo da entrada (`api/tsconfig.json`) e, ANTES de
 * resolver o `extends`, aplica `fixConfig`: se o próprio arquivo não declara `module`, ele força
 * `module`/`moduleResolution` = NodeNext e `strict: false`, sobrescrevendo o `strict: true`
 * herdado. Os erros de tipo só interrompem o deploy com `noEmitOnError: true`; sem isso, a Vercel
 * apenas registra o erro e conclui o deploy.
 *
 * Este script reproduz essa leitura e falha (código 1) se:
 * - houver qualquer erro de tipo na compilação efetiva da Vercel; ou
 * - `api/tsconfig.json` não declarar diretamente `module`, `strict: true` e `noEmitOnError: true`.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(root, 'api/index.ts');
const configFile = ts.findConfigFile(dirname(entry), ts.sys.fileExists);
if (!configFile) {
  console.error('[typecheck:vercel] tsconfig.json da função não encontrado.');
  process.exit(1);
}

const { config: raw, error } = ts.readConfigFile(configFile, ts.sys.readFile);
if (error) {
  console.error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  process.exit(1);
}

const problems = [];
const own = raw.compilerOptions ?? {};
if (own.module === undefined) {
  problems.push(
    '`module` deve ser declarado em api/tsconfig.json (senão a Vercel força strict: false).',
  );
}
if (own.strict !== true) problems.push('`strict: true` deve ser declarado em api/tsconfig.json.');
if (own.noEmitOnError !== true) {
  problems.push(
    '`noEmitOnError: true` deve ser declarado em api/tsconfig.json (erro de tipo interrompe o deploy).',
  );
}

// Mesma sequência do @vercel/node: opções próprias → fixConfig → resolução do extends.
const nodeMajor = Number(process.versions.node.split('.')[0]);
const fixed = { ...raw, compilerOptions: { ...own } };
for (const key of [
  'out',
  'outFile',
  'composite',
  'declarationDir',
  'declarationMap',
  'emitDeclarationOnly',
  'tsBuildInfoFile',
  'incremental',
]) {
  delete fixed.compilerOptions[key];
}
if (fixed.compilerOptions.target === undefined) {
  fixed.compilerOptions.target = nodeMajor >= 16 ? 'ES2021' : nodeMajor >= 14 ? 'ES2020' : 'ES2019';
}
if (fixed.compilerOptions.esModuleInterop === undefined)
  fixed.compilerOptions.esModuleInterop = true;
if (fixed.compilerOptions.module === undefined) {
  fixed.compilerOptions.module = 'NodeNext';
  fixed.compilerOptions.moduleResolution = 'NodeNext';
  fixed.compilerOptions.strict = false;
}
fixed.compilerOptions.noEmit = true;

const parsed = ts.parseJsonConfigFileContent(
  fixed,
  ts.sys,
  dirname(configFile),
  undefined,
  configFile,
);
// O builder usa `files: true`: os arquivos do `include` (como as declarações globais) entram no programa.
const program = ts.createProgram({
  rootNames: [...new Set([entry, ...parsed.fileNames])],
  options: parsed.options,
});
const diagnostics = ts
  .getPreEmitDiagnostics(program)
  .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);

console.log(
  `[typecheck:vercel] ${configFile.replace(`${root}/`, '')}: strict=${parsed.options.strict === true}, ` +
    `module=${ts.ModuleKind[parsed.options.module]}, noEmitOnError=${parsed.options.noEmitOnError === true}`,
);
if (diagnostics.length > 0) {
  console.error(
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    }),
  );
}
for (const problem of problems) console.error(`[typecheck:vercel] ${problem}`);
if (diagnostics.length > 0 || problems.length > 0) process.exit(1);
console.log('[typecheck:vercel] sem erros.');
