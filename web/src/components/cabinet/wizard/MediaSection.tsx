'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { FileText, Star, Upload, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { FORM_MENU_LINK } from '@/lib/partner/cabinet-texts';
import { cardSectionHref } from '@/lib/partner/card-sections';
import {
  E1_MIN_PHOTOS,
  MAX_MENU_PDFS,
  MEDIA_LIMITS,
} from '@/lib/partner/constants';
import type { WizardPdf, WizardPhoto } from '@/lib/partner/form';
import {
  uploadMedia,
  uploadMediaToEstablishment,
  validateMediaFileName,
} from '@/lib/partner/upload';
import { cn } from '@/lib/utils';

import { Field, SectionCard } from './primitives';
import type { SectionProps } from './types';

/** Edit mode passes the establishment id (PDF-add routing, the link to the card's «Меню»). */
type MediaSectionProps = SectionProps & {
  establishmentId?: string;
};

/*
 * Media — two buckets (Decision: photos[type=interior] / menu[photo + PDF≤2]).
 * Files upload through the streaming proxy (uploadMedia) to temp Cloudinary URLs;
 * the create payload materializes them. primary_photo is chosen from interior
 * photos. All uploads in one picker batch are awaited, THEN the form is patched
 * once. The lists are changed as they are at that moment, never rebuilt from
 * the `form` a handler began with: what the partner removed, or the cover they
 * chose, while a file was loading stays so (V5, А6).
 */
export function MediaSection({
  form,
  patch,
  disabled,
  establishmentId,
}: MediaSectionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const interiorRef = useRef<HTMLInputElement>(null);
  const menuPhotoRef = useRef<HTMLInputElement>(null);
  const menuPdfRef = useRef<HTMLInputElement>(null);

  const addPhotos = async (
    files: FileList | null,
    bucket: 'interior' | 'menu',
  ) => {
    if (!files?.length) return;
    const current =
      bucket === 'interior' ? form.interiorPhotos : form.menuPhotos;
    const cap = bucket === 'interior' ? MEDIA_LIMITS.interior : MEDIA_LIMITS.menu;
    setBusy(true);
    setError(null);
    const added: WizardPhoto[] = [];
    for (const file of Array.from(files)) {
      if (current.length + added.length >= cap) {
        setError(`Достигнут лимит — максимум ${cap} фото.`);
        break;
      }
      // Extension pre-check: the OS-supplied mimetype can lie (.ai as PDF), so
      // reject by name before spending the upload round-trip.
      const invalid = validateMediaFileName(file.name, 'photo');
      if (invalid) {
        setError(invalid);
        break;
      }
      const r = await uploadMedia(file, bucket);
      if (!r.ok) {
        setError(r.message);
        break;
      }
      added.push({
        url: r.media.url,
        thumbnail_url: r.media.thumbnail_url,
        preview_url: r.media.preview_url,
      });
    }
    if (added.length) {
      patch((now) => {
        if (bucket === 'menu') return { menuPhotos: [...now.menuPhotos, ...added] };
        const interiorPhotos = [...now.interiorPhotos, ...added];
        return {
          interiorPhotos,
          primaryPhotoUrl: now.primaryPhotoUrl ?? interiorPhotos[0].url,
        };
      });
    }
    setBusy(false);
  };

  const addPdfs = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError(null);
    const added: WizardPdf[] = [];
    for (const file of Array.from(files)) {
      if (form.menuPdfs.length + added.length >= MAX_MENU_PDFS) {
        setError(`Максимум ${MAX_MENU_PDFS} PDF меню.`);
        break;
      }
      const invalid = validateMediaFileName(file.name, 'pdf');
      if (invalid) {
        setError(invalid);
        break;
      }
      // In edit mode a PDF must attach to the establishment (POST /:id/media —
      // the only path that attaches + OCRs it); in create it goes to temp upload.
      const r = establishmentId
        ? await uploadMediaToEstablishment(file, establishmentId, 'menu')
        : await uploadMedia(file, 'menu');
      if (!r.ok) {
        setError(r.message);
        break;
      }
      added.push({
        url: r.media.url,
        thumbnail_url: r.media.thumbnail_url,
        preview_url: r.media.preview_url,
        file_name: file.name,
      });
    }
    if (added.length) {
      patch((now) => ({
        menuPdfs: [...now.menuPdfs, ...added],
        // Attached — on the server already, before any save of the form (V5).
        // In one change with the list: a save that named the PDF seen while
        // the list did not have it yet would delete it.
        ...(establishmentId && {
          attachedPdfUrls: [...now.attachedPdfUrls, ...added.map((pdf) => pdf.url)],
        }),
      }));
    }
    setBusy(false);
  };

  const removeInterior = (url: string) =>
    patch((now) => {
      const next = now.interiorPhotos.filter((p) => p.url !== url);
      return {
        interiorPhotos: next,
        primaryPhotoUrl:
          now.primaryPhotoUrl === url
            ? (next[0]?.url ?? null)
            : now.primaryPhotoUrl,
      };
    });

  return (
    <SectionCard
      id="section-media"
      title="Фотографии и меню"
      description={`Фото заведения (от ${E1_MIN_PHOTOS} для публикации) и меню — фото или PDF.`}
    >
      {/* Interior photos */}
      <Field label={`Фото заведения — ${form.interiorPhotos.length}/${MEDIA_LIMITS.interior}`}>
        <div className="flex flex-wrap gap-3">
          {form.interiorPhotos.map((p) => (
            <Thumb
              key={p.url}
              src={p.thumbnail_url ?? p.url}
              primary={form.primaryPhotoUrl === p.url}
              disabled={disabled}
              onPrimary={() => patch({ primaryPhotoUrl: p.url })}
              onRemove={() => removeInterior(p.url)}
            />
          ))}
          {!disabled && (
            <UploadTile
              busy={busy}
              onClick={() => interiorRef.current?.click()}
            />
          )}
        </div>
        <input
          ref={interiorRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void addPhotos(e.target.files, 'interior');
            e.target.value = '';
          }}
        />
        <p className="text-caption-m text-figma-text-grey">
          Первое фото станет обложкой — отметьте звездой нужное.
        </p>
      </Field>

      {/* Menu photos */}
      <Field label={`Фото меню — ${form.menuPhotos.length}/${MEDIA_LIMITS.menu}`}>
        <div className="flex flex-wrap gap-3">
          {form.menuPhotos.map((p) => (
            <Thumb
              key={p.url}
              src={p.thumbnail_url ?? p.url}
              disabled={disabled}
              onRemove={() =>
                patch((now) => ({
                  menuPhotos: now.menuPhotos.filter((x) => x.url !== p.url),
                }))
              }
            />
          ))}
          {!disabled && (
            <UploadTile
              busy={busy}
              onClick={() => menuPhotoRef.current?.click()}
            />
          )}
        </div>
        <input
          ref={menuPhotoRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void addPhotos(e.target.files, 'menu');
            e.target.value = '';
          }}
        />
      </Field>

      {/* Menu PDFs */}
      <Field label={`Меню в PDF — ${form.menuPdfs.length}/${MAX_MENU_PDFS}`}>
        <div className="flex flex-wrap gap-3">
          {form.menuPdfs.map((pdf) => (
            <div
              key={pdf.url}
              className="relative flex w-40 items-center gap-2 rounded-m border border-border bg-background p-2"
            >
              <FileText className="size-5 shrink-0 text-brand" />
              <span className="line-clamp-2 text-caption-m text-foreground">
                {pdf.file_name}
              </span>
              {!disabled && (
                <button
                  type="button"
                  aria-label="Удалить PDF"
                  onClick={() =>
                    patch((now) => ({
                      menuPdfs: now.menuPdfs.filter((x) => x.url !== pdf.url),
                    }))
                  }
                  className="absolute -top-2 -right-2 rounded-full bg-background p-0.5 text-figma-text-dark shadow-sm"
                >
                  <X className="size-4" />
                </button>
              )}
            </div>
          ))}
          {!disabled && form.menuPdfs.length < MAX_MENU_PDFS && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => menuPdfRef.current?.click()}
            >
              <FileText className="size-4" />
              Загрузить PDF
            </Button>
          )}
        </div>
        <input
          ref={menuPdfRef}
          type="file"
          accept=".pdf,application/pdf"
          hidden
          onChange={(e) => {
            void addPdfs(e.target.files);
            e.target.value = '';
          }}
        />
      </Field>

      {busy && (
        <p className="text-caption-m text-figma-text-grey">Загрузка…</p>
      )}
      {error && <p className="text-caption-m text-error-dark">{error}</p>}

      {/* The recognised dishes and the restart of their recognition live in
          the card's «Меню» section, with its warning (part 1 of «Кабинет
          партнёра на сайте», T12) — one place, not two. */}
      {establishmentId && (
        <p className="text-caption-m text-figma-text-grey">
          {FORM_MENU_LINK.before}
          <Link
            href={cardSectionHref(establishmentId, 'menu')}
            className="text-foreground underline underline-offset-2 hover:text-brand-dark"
          >
            {FORM_MENU_LINK.link}
          </Link>
          {FORM_MENU_LINK.after}
        </p>
      )}
    </SectionCard>
  );
}

function Thumb({
  src,
  primary,
  disabled,
  onPrimary,
  onRemove,
}: {
  src: string;
  primary?: boolean;
  disabled?: boolean;
  onPrimary?: () => void;
  onRemove: () => void;
}) {
  return (
    <div
      className={cn(
        'relative size-24 overflow-hidden rounded-m border bg-muted',
        primary ? 'border-brand ring-2 ring-brand/40' : 'border-border',
      )}
    >
      <Image src={src} alt="" fill sizes="96px" className="object-cover" />
      {!disabled && (
        <>
          {onPrimary && (
            <button
              type="button"
              aria-label="Сделать обложкой"
              onClick={onPrimary}
              className={cn(
                'absolute bottom-1 left-1 rounded-full p-1',
                primary
                  ? 'bg-brand text-text-on-primary'
                  : 'bg-background/80 text-figma-text-dark',
              )}
            >
              <Star className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label="Удалить фото"
            onClick={onRemove}
            className="absolute top-1 right-1 rounded-full bg-background/80 p-0.5 text-figma-text-dark"
          >
            <X className="size-4" />
          </button>
        </>
      )}
    </div>
  );
}

function UploadTile({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="flex size-24 flex-col items-center justify-center gap-1 rounded-m border border-dashed border-border bg-background text-figma-text-grey transition-colors hover:border-brand hover:text-brand disabled:opacity-50"
    >
      <Upload className="size-5" />
      <span className="text-caption-s">Добавить</span>
    </button>
  );
}
