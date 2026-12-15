import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import vm from 'node:vm';
import ts from 'typescript';

const workerSource = ts.createSourceFile('worker.ts', fs.readFileSync(
  path.resolve(__dirname, '../node_modules/expo-sqlite/web/worker.ts'), 'utf8',
), ts.ScriptTarget.Latest, true);

function workerStatement(predicate: (node: ts.Statement) => boolean): string {
  const statement = workerSource.statements.find(predicate);
  assert.ok(statement, 'Nie znaleziono fragmentu workera expo-sqlite');
  return ts.transpileModule(statement.getText(workerSource), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

const columnCode = workerStatement((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'getColumnValue');
const readColumn = vm.runInNewContext(columnCode + '; getColumnValue;', {
  SQLite: { SQLITE_BLOB: 4 },
}) as (sqlite: unknown, stmt: number, index: number) => Uint8Array;

test('BLOB zachowuje bajty po nadpisaniu pamięci kolejnym wierszem SQLite', () => {
  const heap = new Uint8Array([0, 10, 20, 30, 0]);
  const sqlite = { column_type: () => 4, column_blob: () => heap.subarray(1, 4) };
  const first = readColumn(sqlite, 1, 0);
  heap.set([40, 50, 60], 1);
  const second = readColumn(sqlite, 1, 0);
  assert.deepEqual([...first], [10, 20, 30]);
  assert.deepEqual([...second], [40, 50, 60]);
});

test('BLOB można wysłać po memory.grow odpinającym poprzedni bufor WASM', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const heap = new Uint8Array(memory.buffer);
  heap.set([10, 20, 30], 8);
  const result = readColumn({ column_type: () => 4, column_blob: () => heap.subarray(8, 11) }, 1, 0);
  memory.grow(1);
  assert.equal(heap.byteLength, 0);
  assert.deepEqual([...structuredClone(result)], [10, 20, 30]);
});

for (const failedSends of [1, 2]) {
  test('Kolejne zapytanie działa po błędach wysłania wyniku: ' + failedSends, async () => {
    const sent: { id: number; result: unknown; error: Error | null }[] = [];
    let attempts = 0;
    const context = vm.createContext({
      self: {},
      Error,
      handleMessageImpl: async (message: { id: number }) => message.id,
      sendWorkerResult: (response: typeof sent[number]) => {
        if (++attempts <= failedSends) throw new Error('DataCloneError');
        sent.push(response);
      },
    });
    const handler = workerStatement((node) => ts.isExpressionStatement(node) && node.getText(workerSource).startsWith('self.onmessage ='));
    vm.runInContext('let _messageQueue = Promise.resolve(); ' + handler, context);
    vm.runInContext('self.onmessage({ data: { id: 1 } }); self.onmessage({ data: { id: 2 } });', context);
    await vm.runInContext('_messageQueue', context);
    assert.equal(sent.at(-1)?.id, 2);
    assert.equal(sent.at(-1)?.result, 2);
    assert.equal(sent.at(-1)?.error, null);
    if (failedSends === 1) {
      assert.equal(sent[0].id, 1);
      assert.equal(sent[0].result, null);
      assert.equal(sent[0].error?.message, 'DataCloneError');
    }
  });
}
