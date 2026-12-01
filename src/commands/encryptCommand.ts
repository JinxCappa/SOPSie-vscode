import * as vscode from 'vscode';
import { SopsRunner } from '../sops/sopsRunner';
import { SopsDetector } from '../sops/sopsDetector';
import { ConfigManager } from '../config/configManager';
import { DecryptionSnapshot } from '../state/fileStateTracker';
import { handleError } from '../utils/errorHandler';
import { logger } from '../services/loggerService';

/**
 * Register the encrypt command.
 * Encrypts the active file in-place using SOPS and the matching creation rule.
 */
export function registerEncryptCommand(
    sopsRunner: SopsRunner,
    sopsDetector: SopsDetector,
    configManager: ConfigManager,
    onEncrypted: (uri: vscode.Uri) => Promise<void>,
    getDecryptionSnapshot: (uri: vscode.Uri) => DecryptionSnapshot | undefined,
    clearDecryptedState: (uri: vscode.Uri) => void
): vscode.Disposable {
    return vscode.commands.registerCommand('sopsie.encrypt', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            logger.debug('Encrypt command: No active editor');
            vscode.window.showWarningMessage('No active editor');
            return;
        }

        const uri = editor.document.uri;
        logger.debug(`Encrypt command: Processing ${uri.fsPath}`);

        if (uri.scheme !== 'file') {
            logger.debug('Encrypt command: Skipping non-file scheme');
            vscode.window.showWarningMessage('Can only encrypt local files');
            return;
        }

        if (sopsDetector.isDocumentEncrypted(editor.document)) {
            logger.debug('Encrypt command: File is already encrypted');
            vscode.window.showInformationMessage('File is already SOPS-encrypted');
            return;
        }

        logger.debug('Encrypt command: Starting encryption');
        try {
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: 'Encrypting file...',
                    cancellable: false
                },
                async () => {
                    // Get current content and encrypt it
                    const content = editor.document.getText();

                    // Find the config file to use (supports both .sops.yaml and .sops.yml)
                    const configPath = configManager.getConfigPath(uri);
                    logger.debug(`Encrypt command: Config path for ${uri.fsPath}: ${configPath ?? 'not found'}`);

                    const { encrypted } = await sopsRunner.encryptContentIfChanged(
                        content,
                        uri.fsPath,
                        configPath ?? undefined,
                        getDecryptionSnapshot(uri)
                    );

                    // Replace editor content with encrypted content
                    const edit = new vscode.WorkspaceEdit();
                    const fullRange = new vscode.Range(
                        editor.document.positionAt(0),
                        editor.document.positionAt(content.length)
                    );
                    edit.replace(uri, fullRange, encrypted);
                    if (!await vscode.workspace.applyEdit(edit)) {
                        throw new Error('Failed to replace the editor content with ciphertext');
                    }

                    // The buffer is ciphertext now, so the save below must
                    // not run auto-encrypt on it again
                    clearDecryptedState(uri);

                    // Save the file
                    await editor.document.save();

                    // Notify that file was encrypted
                    await onEncrypted(uri);
                }
            );

            logger.debug(`Encrypt command: Successfully encrypted ${uri.fsPath}`);
            vscode.window.showInformationMessage('File encrypted successfully');
        } catch (error) {
            logger.debug(`Encrypt command: Failed to encrypt ${uri.fsPath}`);
            handleError(error);
        }
    });
}
