import { expect, test } from "bun:test";
import { jsonlLines, parseJsonl } from "../src/jsonl";

test("linha ilegível no meio do arquivo falha citando o label e o número da linha", () => {
  expect(() => parseJsonl('{"a":1}\nbroken\n', "ledger")).toThrow('ledger: line 2 unreadable');
});

test("última linha completa que não faz parse é corrupção, não append interrompido", () => {
  expect(() => parseJsonl('{"a":1}\nbroken\n\n', "audit")).toThrow('audit: line 2 unreadable');
});

test("cauda sem newline é descartada e reportada em droppedTail", () => {
  expect(parseJsonl('{"a":1}\n{"b":2', "ledger")).toEqual({
    entries: [{ a: 1 }],
    droppedTail: true,
  });
});

test("linhas vazias não contam como entrada", () => {
  expect(jsonlLines('{"a":1}\n\n   \n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
});
