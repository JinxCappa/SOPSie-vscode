import * as vscode from 'vscode';

/**
 * The ciphertext a file held when it was decrypted in-place, and the
 * plaintext that decryption produced.
 */
export interface DecryptionSnapshot {
    ciphertext: string;
    plaintext: string;
}

/**
 * Tracks the decryption state of files.
 * Files are marked as decrypted when they've been decrypted in-place
 * and need to be re-encrypted on save.
 */
export class FileStateTracker {
    private decryptedFiles = new Map<string, DecryptionSnapshot | undefined>();

    /**
     * Mark a file as decrypted, optionally remembering what it was
     * decrypted from so an unchanged buffer can get its ciphertext back
     * even after the plaintext was saved over it (e.g. by autosave).
     */
    markDecrypted(uri: vscode.Uri, snapshot?: DecryptionSnapshot): void {
        this.decryptedFiles.set(uri.toString(), snapshot);
    }

    /**
     * Mark a file as encrypted (remove from decrypted set)
     */
    markEncrypted(uri: vscode.Uri): void {
        this.decryptedFiles.delete(uri.toString());
    }

    /**
     * Check if a file is marked as decrypted
     */
    isMarkedDecrypted(uri: vscode.Uri): boolean {
        return this.decryptedFiles.has(uri.toString());
    }

    /**
     * Get the snapshot recorded when the file was decrypted, if any
     */
    getSnapshot(uri: vscode.Uri): DecryptionSnapshot | undefined {
        return this.decryptedFiles.get(uri.toString());
    }

    /**
     * Clear tracking for a specific file
     */
    clearFile(uri: vscode.Uri): void {
        this.decryptedFiles.delete(uri.toString());
    }

    /**
     * Clear all tracked files
     */
    clear(): void {
        this.decryptedFiles.clear();
    }
}
