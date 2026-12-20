/**
 * Minimal ambient declaration for `ssh2`, which ships no TypeScript definitions.
 * Only the surface the SSH pool uses is declared; everything else stays untyped so
 * the pool cannot grow unexamined dependencies on it.
 */

declare module 'ssh2' {
  export interface ConnectConfig {
    host: string;
    port: number;
    username: string;
    password?: string;
    privateKey?: string | Buffer;
    passphrase?: string;
    readyTimeout: number;
    keepaliveInterval: number;
    keepaliveCountMax: number;
    /** Called with the raw host key before the handshake completes; false refuses. */
    hostVerifier?: (key: Buffer) => boolean;
  }

  export interface ExecStream extends NodeJS.ReadableStream {
    stderr: NodeJS.ReadableStream;
    /** Writes to the remote process stdin. */
    write(data: string | Buffer): boolean;
    end(data?: string | Buffer): void;
    signal?(name: string): void;
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): this;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
  }

  export class Client {
    connect(config: ConnectConfig): void;
    exec(command: string, callback: (error: Error | undefined, stream: ExecStream | null) => void): void;
    sftp(callback: (error: Error | undefined, sftp: SftpWrapper | null) => void): void;
    end(): void;
    /** Client is an EventEmitter; emit is how the pool surfaces a host key refusal. */
    emit(event: 'error', error: Error): boolean;
    on(event: 'ready', listener: () => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    on(event: 'close', listener: (hadError: boolean) => void): this;
    removeAllListeners(event?: string): this;
  }

  export interface SftpWrapper {
    writeFile(path: string, data: Buffer | string, callback: (error: Error | undefined) => void): void;
  }
}
