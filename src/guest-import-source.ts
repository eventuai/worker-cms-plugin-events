import { IMPORT_MAX_BYTES, ImportValidationError, readImportSheets, type ImportSheet } from './import-upload';
import { cmsUserId } from './permissions';

interface ImportFileScope {
  tenant: string;
  plugin: string;
  user: string;
  target: string;
}

export interface GuestImportEnv {
  CMS_TENANT_ID?: string;
  IMPORT_FILES?: {
    readWorkbook(name: string, data: ArrayBuffer): Promise<{ sheets: ImportSheet[] } | { error: string }>;
    stageSource(scope: ImportFileScope, csv: string): Promise<string>;
    readSource(scope: ImportFileScope, id: string): Promise<string | null>;
  };
}

export type GuestImportFormSource = { importId: string } | { csv: string };

/** Adapts the shared file service to an authenticated event or guest-list route. */
export class GuestImportSource {
  constructor(
    private readonly env: GuestImportEnv,
    private readonly request: Request,
    private readonly target: string,
  ) {}

  async readWorkbook(file: File): Promise<ImportSheet[]> {
    const service = this.env.IMPORT_FILES;
    if (!service) return readImportSheets(file);
    if (file.size > IMPORT_MAX_BYTES) throw new ImportValidationError('The import file exceeds 10 MB. Split it into smaller files.');
    const result = await service.readWorkbook(file.name, await file.arrayBuffer());
    if ('error' in result) throw new ImportValidationError(result.error);
    return result.sheets;
  }

  async stage(csv: string): Promise<GuestImportFormSource> {
    const service = this.env.IMPORT_FILES;
    if (!service) return { csv };
    return { importId: await service.stageSource(this.#scope(), csv) };
  }

  async load(form: FormData): Promise<{ csv: string; fields: GuestImportFormSource }> {
    const service = this.env.IMPORT_FILES;
    if (!service) {
      const value = form.get('csv');
      const csv = typeof value === 'string' ? value.trim() : '';
      return { csv, fields: { csv } };
    }
    const importId = form.get('import_id');
    const csv = typeof importId === 'string' ? await service.readSource(this.#scope(), importId) : null;
    if (typeof importId !== 'string' || csv === null) {
      throw new ImportValidationError('The import review is missing or expired. Upload the file again to review it.');
    }
    return { csv, fields: { importId } };
  }

  #scope(): ImportFileScope {
    const user = cmsUserId(this.request);
    const tenant = this.env.CMS_TENANT_ID;
    if (!tenant || !user) throw new ImportValidationError('Import requires a signed-in CMS user.');
    return { tenant, plugin: 'events', user, target: this.target };
  }
}
