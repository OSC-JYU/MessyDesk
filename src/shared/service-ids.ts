// Service ids (queue topics) and message roles the backend itself relies on. These names are
// part of the contract with MD-consumers and the services, so they must not change.

export const SERVICE = {
    /** md-sharp attached as the thumbnail topic. */
    THUMBNAILER: 'md-thumbnailer',
    /** Image operations (EXIF rotation, service-group logos). */
    SHARP: 'md-sharp',
    /** PDF thumbnails (uploads, versions, split pages) and the Poppler crunchers. */
    POPPLER: 'md-poppler',
    /** Former second Poppler topic (split-page thumbnails); still recognised in callbacks. */
    POPPLER_FS: 'md-poppler_fs',
    /** PDF splitter: the only cruncher for an original PDF. */
    PDF_SPLITTER: 'md-pypdf_fs',
    /** Older name of the splitter, still recognised in callbacks. */
    PDF_SPLITTER_LEGACY: 'md-pdf-splitter_fs',
    ZIP: 'md-zip_fs',
    SOLR: 'md-solr',
    /** Basic text tasks; its "Add note" task makes the note files. */
    TEXT_BASE: 'md-text-base_fs',
} as const;

export const ROLE = {
    THUMBNAIL: 'thumbnail',
    THUMBNAILS: 'thumbnails',
    INTERNAL_VERSIONING: 'internal_versioning',
    EXIF_ROTATE: 'exif_rotate',
    PDF_INTAKE: 'pdf_intake',
} as const;

export const THUMBNAIL_PARAMS = { width: 800, type: 'jpeg' };
export const PDF_THUMBNAIL_PARAMS = { page: 1, previewResolution: 150, thumbnailResolution: 80 };

/** `original-pdf` is retained for legacy records. New documents and pages use `pdf`. */
export const FILE_TYPE = {
    ORIGINAL_PDF: 'original-pdf',
    PDF: 'pdf',
} as const;

export function isPdfType(type: unknown): boolean {
    return type === FILE_TYPE.PDF || type === FILE_TYPE.ORIGINAL_PDF;
}
