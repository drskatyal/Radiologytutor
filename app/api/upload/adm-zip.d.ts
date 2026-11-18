// Ambient types for `adm-zip` (the package ships no .d.ts). Used by
// server-side .zip ingestion and DICOM export/ZIP tests.
declare module "adm-zip" {
  interface IZipEntry {
    entryName: string;
    isDirectory: boolean;
    getData(): Buffer;
  }
  class AdmZip {
    constructor(input?: Buffer | string);
    getEntries(): IZipEntry[];
    readFile(entry: string | IZipEntry): Buffer | null;
    addFile(entryName: string, data: Buffer, comment?: string, attr?: number): void;
    addLocalFolder(localPath: string, zipPath?: string): void;
    toBuffer(): Buffer;
    writeZip(targetFileName: string): void;
  }
  export = AdmZip;
}
