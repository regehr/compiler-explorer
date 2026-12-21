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

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {CireLlvmCompiler, getCompilerTypeByKey} from '../lib/compilers/index.js';
import {BypassCache} from '../types/compilation/compilation.interfaces.js';
import type {UnprocessedExecResult} from '../types/execution/execution.interfaces.js';
import {makeCompilationEnvironment, makeFakeCompilerInfo} from './utils.js';

const source = 'define double @square(double %x) { %r = fmul double %x, %x ret double %r }';

function toolResult(code: number, stdout: string, stderr: string): UnprocessedExecResult {
    return {
        code,
        stdout,
        stderr,
        okToCache: true,
        execTime: 1,
        timedOut: false,
        truncated: false,
        filenameTransform: x => x,
    };
}

describe('CIRE_LLVM', () => {
    let compiler: CireLlvmCompiler;

    beforeEach(() => {
        const env = makeCompilationEnvironment({
            languages: {llvm: {id: 'llvm', extensions: ['.ll']}},
            doCache: false,
        });
        compiler = new CireLlvmCompiler(makeFakeCompilerInfo({exe: '/opt/llvm/bin/CIRE_LLVM', lang: 'llvm'}), env);
    });

    afterEach(() => vi.restoreAllMocks());

    function compile(options: string[]) {
        return compiler.compile(source, options, {}, {}, BypassCache.None, [], {}, [], []);
    }

    it('shows JSON and the text report in the compiler and output panes', async () => {
        expect(getCompilerTypeByKey('cire-llvm')).toBe(CireLlvmCompiler);
        const options = ['--function=square', '--default-domain=[1,2]'];
        const json = '{\n  "function": "square"\n}';
        const report = 'CIRE Error Analysis Report\n  Absolute Error Bound: 4.44e-16';

        vi.spyOn(compiler, 'exec').mockImplementation(async (exe, args) => {
            expect(exe).toBe(compiler.compiler.exe);
            const inputFile = args.at(-1)!;
            expect(inputFile).toMatch(/\.ll$/);
            expect(await fs.readFile(inputFile, 'utf8')).toBe(source);
            expect(args).toEqual(['-o', expect.any(String), ...options, inputFile]);
            await fs.writeFile(args[1], json);
            return toolResult(0, report, '');
        });

        const result = await compile(options);
        expect(result.code).toBe(0);
        expect(result.languageId).toBe('plaintext');
        expect(result.asm).toEqual(json.split('\n').map(text => ({text, source: null})));
        expect(result.stdout.map(line => line.text)).toEqual(report.split('\n'));
    });

    it('shows analysis failures in the output pane', async () => {
        const error = 'Error: No domain arguments provided';
        vi.spyOn(compiler, 'exec').mockResolvedValue(toolResult(1, '', error));
        const result = await compile([]);
        expect(result.code).toBe(1);
        expect(result.stderr.map(line => line.text)).toContain(error);
    });
});
