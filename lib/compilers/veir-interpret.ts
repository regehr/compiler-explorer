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

import path from 'node:path';

import type {CompilationResult, ExecutionOptionsWithEnv} from '../../types/compilation/compilation.interfaces.js';
import type {PreliminaryCompilerInfo} from '../../types/compiler.interfaces.js';
import type {UnprocessedExecResult} from '../../types/execution/execution.interfaces.js';
import type {ParseFiltersAndOutputOptions} from '../../types/features/filters.interfaces.js';
import type {ResultLine} from '../../types/resultline/resultline.interfaces.js';
import {CompilationEnvironment} from '../compilation-env.js';
import * as utils from '../utils.js';
import {BaseParser} from './argument-parsers.js';
import {type InterpreterStreams, IrInterpreter} from './ir-interpreter.js';

export const veirTimeoutMessage = `veir-interpret ran out of time interpreting your program.

It has no limit on the number of steps it takes, so a program
that does not terminate always ends this way.`;

const importedFilename = 'imported.mlir';
const importedPrettyFilename = 'imported.pretty.mlir';

// Interprets MLIR in the generic syntax, the only one VeIR reads. LLVM IR is first imported with MLIR's own tools,
// found in the directory the compiler's mlirToolsPath property names.
export class VeirInterpretCompiler extends IrInterpreter {
    private readonly mlirToolsPath: string;

    static override get key() {
        return 'veir-interpret';
    }

    override readonly timeoutMessage = veirTimeoutMessage;

    constructor(info: PreliminaryCompilerInfo, env: CompilationEnvironment) {
        super(info, env);
        this.mlirToolsPath = this.compilerProps<string>(`compiler.${this.compiler.id}.mlirToolsPath`, '');
    }

    // veir-interpret can't report a version, so whatever installs it leaves one in a file beside it.
    override async getVersion() {
        if (this.compiler.explicitVersion) return super.getVersion();
        const version = await utils.tryReadTextFile(path.join(path.dirname(this.compiler.exe), 'VERSION'));
        return {stdout: version?.trim() || 'VeIR (unknown version)', stderr: '', code: 0};
    }

    override getArgumentParserClass(): any {
        return BaseParser;
    }

    override getCompilerResultLanguageId(_filters?: ParseFiltersAndOutputOptions): string {
        return 'mlir';
    }

    // The result goes to stdout: there is no -o.
    override optionsForFilter(_filters: ParseFiltersAndOutputOptions, _outputFilename: string) {
        return [];
    }

    override splitStreams(stdout: string, stderr: string): InterpreterStreams {
        // Nothing VeIR interprets can write output, so both streams are its own.
        return {report: stdout + stderr, programOutput: ''};
    }

    // The exit status is never the program's: a result or undefined behaviour exits with 0, and anything else means
    // VeIR could not interpret the module.
    override ranTheProgram(_report: string): boolean {
        return false;
    }

    override reportsItsOwnExit(_report: string): boolean {
        return true;
    }

    // Positions in imported LLVM IR are in the MLIR made from it, so they mustn't pass for positions in the source.
    override maskInputFilename(report: string, transformedInputFilename: string): string {
        const imported = path.join(path.dirname(transformedInputFilename), importedFilename);
        return super.maskInputFilename(report, transformedInputFilename).split(imported).join(importedFilename);
    }

    override async runCompiler(
        compiler: string,
        options: string[],
        inputFilename: string,
        execOptions: ExecutionOptionsWithEnv,
        filters?: ParseFiltersAndOutputOptions,
    ): Promise<CompilationResult> {
        if (this.lang.id !== 'llvm') {
            return await super.runCompiler(compiler, options, inputFilename, execOptions, filters);
        }

        execOptions ??= this.getDefaultExecOptions();
        execOptions.customCwd ??= path.dirname(inputFilename);

        const importedPath = path.join(path.dirname(inputFilename), importedFilename);
        const imported = await this.importLlvmIr(inputFilename, importedPath, execOptions);
        const importResult = this.transformToCompilationResult(imported, inputFilename);
        if (imported.code !== 0) {
            return {
                ...importResult,
                stderr: this.withoutImportedTags(importResult.stderr),
                languageId: this.getCompilerResultLanguageId(filters),
            };
        }

        const source = this.filename(inputFilename);
        const result = await super.runCompiler(
            compiler,
            options.map(option => (option === source ? this.filename(importedPath) : option)),
            inputFilename,
            execOptions,
            filters,
        );
        // The importer warns about anything it drops, which can change what the program means.
        return {...result, stderr: this.withoutImportedTags([...importResult.stderr, ...result.stderr])};
    }

    /** An editor outside a tree marks a tagged line whatever file the tag names, so only tags for the source can stay. */
    private withoutImportedTags(lines: ResultLine[]): ResultLine[] {
        return lines.map(({tag, ...line}) =>
            tag && tag.file !== importedFilename && tag.file !== importedPrettyFilename ? {...line, tag} : line,
        );
    }

    /** Import LLVM IR the way VeIR's own tests do. Gives the result of the last step that ran. */
    private async importLlvmIr(
        inputFilename: string,
        importedPath: string,
        execOptions: ExecutionOptionsWithEnv,
    ): Promise<UnprocessedExecResult> {
        const prettyPath = path.join(path.dirname(importedPath), importedPrettyFilename);
        const translated = await this.exec(
            path.join(this.mlirToolsPath, 'mlir-translate'),
            ['--import-llvm', this.filename(inputFilename), '-o', this.filename(prettyPath)],
            execOptions,
        );
        if (translated.code !== 0) return translated;

        const printed = await this.exec(
            path.join(this.mlirToolsPath, 'mlir-opt'),
            [
                '--mlir-print-op-generic',
                '--mlir-print-local-scope',
                this.filename(prettyPath),
                '-o',
                this.filename(importedPath),
            ],
            execOptions,
        );
        return {...printed, stderr: translated.stderr + printed.stderr};
    }
}
