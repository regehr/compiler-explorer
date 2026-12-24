// Copyright (c) 2026, Compiler Explorer Authors
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
//     * Redistributions of source code must retain the above copyright notice,
//       this list of conditions and the following disclaimer.
//     * Redistributions in binary form must reproduce the above copyright
//       notice, this list of conditions and the following disclaimer in the
//       documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.

import fs from 'node:fs/promises';
import path from 'node:path';

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {VeirInterpretCompiler} from '../lib/compilers/index.js';
import * as utils from '../lib/utils.js';
import type {UnprocessedExecResult} from '../types/execution/execution.interfaces.js';
import {
    makeCompilationEnvironment,
    makeFakeCompilerInfo,
    makeFakeParseFiltersAndOutputOptions,
    newTempDir,
} from './utils.js';

const languages = {
    llvm: {id: 'llvm'},
    mlir: {id: 'mlir'},
} as const;

const mlirToolsPath = path.join('/opt', 'llvm', 'bin');
const mlirTranslate = path.join(mlirToolsPath, 'mlir-translate');
const mlirOpt = path.join(mlirToolsPath, 'mlir-opt');

function makeCompiler(lang: keyof typeof languages, exe = '/opt/veir/bin/veir-interpret') {
    const info = makeFakeCompilerInfo({id: 'veir', exe, lang});
    const props = {'compiler.veir.mlirToolsPath': mlirToolsPath};
    return new VeirInterpretCompiler(info, makeCompilationEnvironment({languages, props}));
}

describe('veir-interpret compiler', () => {
    let dir: string;

    beforeEach(() => {
        dir = newTempDir();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    // Runs the compiler with each tool answering as given, and says which tools ran with what.
    async function interpret(
        lang: keyof typeof languages,
        inputName: string,
        answers: Record<string, Partial<UnprocessedExecResult>>,
        userOptions: string[] = [],
    ) {
        const compiler = makeCompiler(lang);
        const input = path.join(dir, inputName);
        const calls: {tool: string; args: string[]}[] = [];
        vi.spyOn(compiler, 'exec').mockImplementation(async (exe, args) => {
            const tool = path.basename(exe);
            calls.push({tool, args});
            return {
                code: 0,
                okToCache: true,
                filenameTransform: (x: string) => x,
                stdout: '',
                stderr: '',
                execTime: 0,
                timedOut: false,
                truncated: false,
                ...answers[tool],
            } as UnprocessedExecResult;
        });
        const result = await compiler.runCompiler(
            compiler.getInfo().exe,
            [...userOptions, input],
            input,
            compiler.getDefaultExecOptions(),
        );
        const report = () => fs.readFile(compiler.getOutputFilename(dir, compiler.outputFilebase), 'utf8');
        return {result, calls, input, report};
    }

    // ---- Arguments ----

    it('adds no arguments of its own', () => {
        const filters = makeFakeParseFiltersAndOutputOptions({});
        const args = makeCompiler('mlir').prepareArguments([], filters, {}, 'example.mlir', 'output.txt', [], []);
        expect(args).toEqual(['example.mlir']);
    });

    // ---- MLIR ----

    it('hands MLIR straight to the interpreter', async () => {
        const {result, calls, input, report} = await interpret('mlir', 'example.mlir', {
            'veir-interpret': {stdout: 'Program output: #[0x0000002a#32]\n'},
        });
        expect(calls).toEqual([{tool: 'veir-interpret', args: [input]}]);
        expect(result.code).toBe(0);
        expect(await report()).toBe('Program output: #[0x0000002a#32]\n');
    });

    it('shows undefined behaviour as a result, at its place in the source', async () => {
        const {result, report} = await interpret('mlir', 'example.mlir', {
            'veir-interpret': {
                stdout: `Undefined behavior\n${path.join(dir, 'example.mlir')}:8:5: note: triggered here\n`,
            },
        });
        expect(result.code).toBe(0);
        expect(await report()).toBe('Undefined behavior\n<source>:8:5: note: triggered here\n');
    });

    it('fails when VeIR cannot interpret the module', async () => {
        const {result} = await interpret('mlir', 'example.mlir', {
            'veir-interpret': {code: 1, stderr: 'error: failed to interpret module\n'},
        });
        expect(result.code).toBe(1);
        expect(result.stderr.map(line => line.text)).toEqual(['error: failed to interpret module']);
    });

    // ---- LLVM IR ----

    it('imports LLVM IR as generic MLIR first, and gives the user options to the interpreter only', async () => {
        const {result, calls, input} = await interpret('llvm', 'example.ll', {}, ['--ctree']);
        const pretty = path.join(dir, 'imported.pretty.mlir');
        const imported = path.join(dir, 'imported.mlir');
        expect(calls).toEqual([
            {tool: path.basename(mlirTranslate), args: ['--import-llvm', input, '-o', pretty]},
            {
                tool: path.basename(mlirOpt),
                args: ['--mlir-print-op-generic', '--mlir-print-local-scope', pretty, '-o', imported],
            },
            {tool: 'veir-interpret', args: ['--ctree', imported]},
        ]);
        expect(result.code).toBe(0);
    });

    it('does not pass positions in the imported MLIR off as positions in the LLVM IR', async () => {
        const {report} = await interpret('llvm', 'example.ll', {
            'veir-interpret': {
                stdout: `Undefined behavior\n${path.join(dir, 'imported.mlir')}:5:5: note: triggered here\n`,
            },
        });
        expect(await report()).toBe('Undefined behavior\nimported.mlir:5:5: note: triggered here\n');
    });

    it('marks lines of the LLVM IR for errors in it, but not for errors in the imported MLIR', async () => {
        const inImported = await interpret('llvm', 'example.ll', {
            'veir-interpret': {code: 1, stderr: `${path.join(dir, 'imported.mlir')}:9:5: error: failed\n`},
        });
        expect(inImported.result.stderr).toEqual([{text: 'imported.mlir:9:5: error: failed'}]);

        const inSource = await interpret('llvm', 'example.ll', {
            'mlir-translate': {code: 1, stderr: `${path.join(dir, 'example.ll')}:2:11: error: undefined value\n`},
        });
        expect(inSource.result.stderr[0].tag).toMatchObject({line: 2, column: 11});
    });

    it.each(['mlir-translate', 'mlir-opt'])('stops when %s fails, showing why', async tool => {
        const {result, calls} = await interpret('llvm', 'example.ll', {[tool]: {code: 1, stderr: 'error: no good\n'}});
        expect(calls.at(-1)?.tool).toBe(tool);
        expect(result.code).toBe(1);
        expect(result.stderr.map(line => line.text)).toEqual(['error: no good']);
    });

    it('keeps the warnings of an import that worked', async () => {
        const {result} = await interpret('llvm', 'example.ll', {
            'mlir-translate': {stderr: 'warning: dropped something\n'},
        });
        expect(result.code).toBe(0);
        expect(result.stderr.map(line => line.text)).toEqual(['warning: dropped something']);
    });

    // ---- Version ----

    it('reads its version from the file beside it', async () => {
        const read = vi.spyOn(utils, 'tryReadTextFile').mockResolvedValue('VeIR 52cce1b68 (2026-12-24)\n');
        expect(await makeCompiler('mlir').getVersion()).toMatchObject({stdout: 'VeIR 52cce1b68 (2026-12-24)', code: 0});
        expect(read).toHaveBeenCalledWith(path.join(path.dirname('/opt/veir/bin/veir-interpret'), 'VERSION'));
    });

    it('still has a version without that file', async () => {
        const compiler = makeCompiler('mlir', path.join(dir, 'veir-interpret'));
        expect(await compiler.getVersion()).toMatchObject({stdout: 'VeIR (unknown version)', code: 0});
    });
});
