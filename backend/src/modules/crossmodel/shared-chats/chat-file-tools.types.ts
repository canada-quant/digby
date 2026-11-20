/** CHAT-14 — the data seams of chat-file-tools.ts (injectable in tests). */
export interface ChatFileToolDeps {
  listFiles: (chatId: string) => Promise<Array<{ id: string; filename: string; mimeType: string; sizeBytes: number; createdAt: Date }>>;
  readFile: (chatId: string, fileId: string) => Promise<{ id: string; filename: string; mimeType: string; sizeBytes: number; data: Uint8Array | Buffer } | null>;
  extractText: (buffer: Buffer, filename: string, mimeType: string) => Promise<string | null>;
}
