import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SopsError, SopsErrorType } from '../types';
import { SettingsService } from '../services/settingsService';
import { DecryptionSnapshot } from '../state/fileStateTracker';
import { logger } from '../services/loggerService';
import { getErrorMessage } from '../utils/errorUtils';

/**
 * Wrapper for SOPS CLI operations
 */
export class SopsRunner {
    constructor(private settingsService: SettingsService) {}

    private getWorkingDirectory(filePath: string): string {
        // SOPS looks for .sops.yaml from CWD and walks up the directory tree
        return path.dirname(filePath);
    }

    /**
     * Decrypt a file and return the decrypted content.
     * Format is resolved from the basename so dotfile-only and suffixed
     * dotenv names (`.env`, `.env.local`, `.env.production`) are handled
     * correctly; SOPS's own extension heuristic misses both forms.
     */
    async decrypt(filePath: string): Promise<string> {
        const fileType = SopsRunner.resolveFileType(filePath);
        logger.debug(`SopsRunner: Decrypting ${filePath} (type=${fileType})`);
        return this.runSops([
            '--decrypt',
            '--input-type', fileType,
            '--output-type', fileType,
            filePath
        ], filePath);
    }

    /**
     * Encrypt a file and return the encrypted content.
     * Format is resolved from the basename so dotfile-only and suffixed
     * dotenv names are handled correctly (see {@link decrypt}).
     * @param configPath Optional path to .sops.yaml/.sops.yml config file
     */
    async encrypt(filePath: string, configPath?: string): Promise<string> {
        const fileType = SopsRunner.resolveFileType(filePath);
        logger.debug(`SopsRunner: Encrypting ${filePath} (type=${fileType})`);
        return this.runSops([
            '--encrypt',
            '--input-type', fileType,
            '--output-type', fileType,
            filePath
        ], filePath, configPath);
    }

    /**
     * Encrypt in-memory content for a logical file path.
     *
     * Stages the payload in a secure per-invocation temp file and passes
     * --filename-override so SOPS resolves creation_rules and infers the
     * input/output format from the *original* path, not the temp path.
     * This avoids the Windows-incompatible /dev/stdin trick that an
     * earlier stdin-based version relied on, while still satisfying the
     * rule-matching requirement that motivated dropping the previous
     * temp-file approach.
     *
     * @param configPath Optional path to .sops.yaml/.sops.yml config file
     */
    async encryptContent(content: string, filePath: string, configPath?: string): Promise<string> {
        logger.debug(`SopsRunner: Encrypting content for ${filePath}`);

        // Per-invocation directory with restrictive permissions so other
        // local users cannot read the plaintext while SOPS is reading it.
        const tempDir = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'sopsie-enc-')
        );
        if (process.platform !== 'win32') {
            await fs.promises.chmod(tempDir, 0o700);
        }
        const tempPath = path.join(tempDir, 'payload');
        await fs.promises.writeFile(tempPath, content, {
            encoding: 'utf8',
            mode: 0o600
        });

        try {
            const fileType = SopsRunner.resolveFileType(filePath);
            const args = [
                '--encrypt',
                '--input-type', fileType,
                '--output-type', fileType,
                '--filename-override', filePath,
                tempPath
            ];
            if (configPath) {
                args.unshift('--config', configPath);
            }
            const sopsPath = this.settingsService.getSopsPath();
            const timeout = this.settingsService.getTimeout();
            const cwd = this.getWorkingDirectory(filePath);
            return await this.runCommand(sopsPath, args, cwd, '', timeout);
        } finally {
            try {
                await fs.promises.unlink(tempPath);
                await fs.promises.rmdir(tempDir);
            } catch (err) {
                logger.warn(
                    `Failed to clean up encrypt temp file ${tempPath}: ${getErrorMessage(err)}`
                );
            }
        }
    }

    /**
     * Encrypt in-memory content for a file, keeping the file's current
     * ciphertext when it already decrypts to exactly this content.
     *
     * SOPS draws a fresh data key and a fresh IV per value on every encrypt,
     * so re-encrypting unchanged plaintext rewrites every line of the file
     * and shows up as a full diff in version control. `sops edit` avoids this
     * by comparing before it writes; this does the same for the editor flows.
     *
     * @param configPath Optional path to .sops.yaml/.sops.yml config file
     * @param snapshot What the buffer was decrypted from, used when the
     *     file on disk no longer holds that ciphertext (autosave wrote the
     *     plaintext over it)
     * @returns The ciphertext to write, and whether it differs from the file
     */
    async encryptContentIfChanged(
        content: string,
        filePath: string,
        configPath?: string,
        snapshot?: DecryptionSnapshot
    ): Promise<{ encrypted: string; changed: boolean }> {
        if (snapshot && snapshot.plaintext === content) {
            // Anything else on disk means the file changed after decrypt
            const onDisk = await SopsRunner.readFileOrUndefined(filePath);
            if (onDisk === snapshot.ciphertext || onDisk === snapshot.plaintext) {
                logger.debug(`SopsRunner: ${filePath} unchanged since decrypt, keeping its ciphertext`);
                return { encrypted: snapshot.ciphertext, changed: onDisk !== snapshot.ciphertext };
            }
        }

        const before = await SopsRunner.readFileOrUndefined(filePath);
        if (before) {
            try {
                const current = await this.decrypt(filePath);
                // Re-read so a write that landed during decrypt is not
                // answered with ciphertext of a different plaintext.
                const after = await SopsRunner.readFileOrUndefined(filePath);
                if (current === content && after === before) {
                    logger.debug(`SopsRunner: ${filePath} unchanged, keeping existing ciphertext`);
                    return { encrypted: before, changed: false };
                }
            } catch (err) {
                // Not SOPS-encrypted yet (or not decryptable): encrypt as usual.
                logger.debug(
                    `SopsRunner: Could not decrypt ${filePath} for comparison: ${getErrorMessage(err)}`
                );
            }
        }

        const encrypted = await this.encryptContent(content, filePath, configPath);
        return { encrypted, changed: true };
    }

    private static async readFileOrUndefined(filePath: string): Promise<string | undefined> {
        try {
            return await fs.promises.readFile(filePath, 'utf8');
        } catch {
            return undefined;
        }
    }

    /**
     * Update keys in an encrypted file based on .sops.yaml.
     * Re-encrypts the file with the keys defined in the matching creation rule.
     */
    async updateKeys(filePath: string): Promise<void> {
        logger.debug(`SopsRunner: Updating keys for ${filePath}`);
        await this.runSops(['updatekeys', '--yes', filePath], filePath);
    }

    /**
     * Rotate the data key used to encrypt the file.
     * Decrypts and re-encrypts all values with a new data key.
     */
    async rotate(filePath: string): Promise<void> {
        logger.debug(`SopsRunner: Rotating data key for ${filePath}`);
        await this.runSops(['rotate', '--in-place', filePath], filePath);
    }

    /**
     * Check if SOPS CLI is available
     */
    async checkCliAvailable(): Promise<boolean> {
        try {
            const sopsPath = this.settingsService.getSopsPath();
            await this.runCommand(sopsPath, ['--version'], process.cwd(), '', 5000);
            return true;
        } catch (error) {
            logger.debug(`SOPS CLI check failed: ${getErrorMessage(error)}`);
            return false;
        }
    }

    /**
     * Get SOPS version
     */
    async getVersion(): Promise<string | null> {
        try {
            const sopsPath = this.settingsService.getSopsPath();
            const result = await this.runCommand(sopsPath, ['--version'], process.cwd(), '', 5000);
            return result.trim();
        } catch (error) {
            logger.debug(`Failed to get SOPS version: ${getErrorMessage(error)}`);
            return null;
        }
    }

    /**
     * Resolve the SOPS store type for a file path based on its basename.
     *
     * Handles two corner cases `path.extname` alone gets wrong:
     *   - Dotfile-only names like `.env` (extname returns '' → binary).
     *   - Suffixed dotenv names like `.env.local`, `.env.production` that
     *     SOPS itself also fails to recognise (its auto-detect falls back
     *     to JSON, which chokes on `#` comments or `KEY=value` lines).
     *
     * Exported as a static so tests can exercise it without constructing a
     * full `SopsRunner` instance.
     */
    static resolveFileType(filePath: string): string {
        const base = path.basename(filePath).toLowerCase();

        // Dotenv family: `.env`, `.env.<anything>`, or `*.env`.
        if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
            return 'dotenv';
        }

        const ext = path.extname(base);
        switch (ext) {
            case '.json':
                return 'json';
            case '.ini':
                return 'ini';
            case '.yaml':
            case '.yml':
                return 'yaml';
            default:
                return 'binary';
        }
    }

    private async runSops(args: string[], filePath: string, configPath?: string): Promise<string> {
        const sopsPath = this.settingsService.getSopsPath();
        const timeout = this.settingsService.getTimeout();
        const cwd = this.getWorkingDirectory(filePath);

        // If a config path is provided, add --config flag
        // This works around SOPS CLI's limitation of only accepting .sops.yaml (not .sops.yml)
        if (configPath) {
            logger.debug(`SopsRunner: Using explicit config path: ${configPath}`);
            args = ['--config', configPath, ...args];
        } else {
            logger.debug(`SopsRunner: No explicit config path, SOPS will search from CWD: ${cwd}`);
        }

        return this.runCommand(sopsPath, args, cwd, '', timeout);
    }

    private runCommand(
        cmd: string,
        args: string[],
        cwd: string,
        stdin: string,
        timeout: number
    ): Promise<string> {
        return new Promise((resolve, reject) => {
            // Disable SOPS version check to suppress deprecation warning
            const env = { ...process.env, SOPS_DISABLE_VERSION_CHECK: '1' };
            const proc = spawn(cmd, args, { cwd, env });
            let isSettled = false;

            let stdout = '';
            let stderr = '';

            // Helper to ensure process is cleaned up
            const killProcess = (): void => {
                if (!proc.killed) {
                    proc.kill('SIGTERM');
                    // Give it a moment, then force kill if still running
                    setTimeout(() => {
                        if (!proc.killed) {
                            proc.kill('SIGKILL');
                        }
                    }, 1000);
                }
            };

            const timer = setTimeout(() => {
                if (!isSettled) {
                    isSettled = true;
                    killProcess();
                    reject(this.createError(SopsErrorType.Timeout, `Operation timed out after ${timeout}ms`));
                }
            }, timeout);

            proc.stdout.on('data', (data: Buffer) => {
                stdout += data.toString();
            });

            proc.stderr.on('data', (data: Buffer) => {
                stderr += data.toString();
            });

            if (stdin) {
                proc.stdin.end(stdin);
            } else {
                proc.stdin.end();
            }

            proc.on('close', (code: number | null) => {
                clearTimeout(timer);
                if (!isSettled) {
                    isSettled = true;
                    if (code === 0) {
                        resolve(stdout);
                    } else {
                        reject(this.parseError(stderr, code));
                    }
                }
            });

            proc.on('error', (err: Error) => {
                clearTimeout(timer);
                if (!isSettled) {
                    isSettled = true;
                    killProcess();
                    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                        reject(
                            this.createError(
                                SopsErrorType.CliNotFound,
                                `SOPS CLI not found at "${cmd}"`,
                                'Install SOPS or update the sopsPath setting'
                            )
                        );
                    } else {
                        reject(
                            this.createError(SopsErrorType.Unknown, `Failed to run SOPS: ${err.message}`)
                        );
                    }
                }
            });
        });
    }

    private parseError(stderr: string, code: number | null): SopsError {
        const lowerStderr = stderr.toLowerCase();

        if (
            lowerStderr.includes('could not decrypt') ||
            lowerStderr.includes('failed to get the data key') ||
            lowerStderr.includes('cannot find key')
        ) {
            return this.createError(
                SopsErrorType.KeyAccessDenied,
                'Unable to decrypt file - key access denied',
                stderr,
                'Check your encryption key configuration (age, GPG, KMS, etc.)'
            );
        }

        if (lowerStderr.includes('config file not found') || lowerStderr.includes('.sops.yaml')) {
            return this.createError(
                SopsErrorType.ConfigNotFound,
                'No SOPS configuration found',
                stderr,
                'Create a .sops.yaml or .sops.yml file in your workspace root'
            );
        }

        if (lowerStderr.includes('error parsing') || lowerStderr.includes('yaml:')) {
            return this.createError(
                SopsErrorType.InvalidFile,
                'Invalid file format',
                stderr,
                'Ensure the file is valid YAML/JSON'
            );
        }

        if (lowerStderr.includes('encrypt')) {
            return this.createError(SopsErrorType.EncryptionFailed, 'Encryption failed', stderr);
        }

        if (lowerStderr.includes('decrypt')) {
            return this.createError(SopsErrorType.DecryptionFailed, 'Decryption failed', stderr);
        }

        return this.createError(
            SopsErrorType.Unknown,
            `SOPS failed with code ${code}`,
            stderr
        );
    }

    private createError(
        type: SopsErrorType,
        message: string,
        details?: string,
        suggestedAction?: string
    ): SopsError {
        return {
            type,
            message,
            details,
            recoverable: type !== SopsErrorType.CliNotFound,
            suggestedAction
        };
    }
}
