import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { cache } from 'react';

import { ApiError } from '@/lib/api/types';
import { getBySlug, getReviews } from '@/lib/api/endpoints/establishments';
import { currentVisitor } from '@/lib/api/visitor';
import {
  getMetadata,
  validateCategorySlug,
  validateCitySlug,
} from '@/lib/api/endpoints/metadata';
import { CatalogPagination } from '@/components/catalog/CatalogPagination';
import { MovedTo } from '@/components/establishment/MovedTo';
import { ReviewCard } from '@/components/establishment/ReviewCard';
import { ReviewSchema } from '@/components/establishment/ReviewSchema';
import { ReviewsRetry } from '@/components/establishment/ReviewsRetry';
import { parsePage } from '@/lib/catalog-params';
import { NOT_FOUND_TITLE } from '@/lib/not-found-titles';
import {
  formatRating,
  pluralizeReviews,
  ratingLabel,
} from '@/lib/establishment-helpers';
import { establishmentAddress } from '@/lib/establishment-path';

/*
 * /[city]/[category]/[slug]/reviews — dedicated all-reviews page (Phase A).
 *
 * Server Component, one segment deeper than the establishment detail page;
 * reuses the same slug-validation → fetch → 404 → own-address chain (a foreign
 * city/category redirects to the card's own /reviews, keeping ?page). Renders
 * the full paginated review list vertically (the detail page's ReviewCarousel
 * shows only the first ~5 with a "Все N отзывов →" link pointing here).
 *
 * Two server-only fetches:
 *   - getCachedBySlug(slug): establishment entity (name, rating, count, slug) for
 *     the H1 / rating summary / breadcrumb / metadata / Review JSON-LD. Wrapped
 *     in React.cache so generateMetadata + the page body share one roundtrip.
 *   - getReviews(slug, {page, limit}): the paginated review page. An empty list
 *     is a VALID state (graceful empty-state), NOT a 404. A genuine fetch error
 *     never masquerades as "no reviews" (reviews ARE this page's content): the
 *     page keeps its title and crumbs and says «Не удалось загрузить отзывы»
 *     with «Повторить» (ReviewsRetry — the page is force-dynamic, so a refresh
 *     re-renders it). Before 18.10 the error went to (public)/error.tsx, which
 *     printed Next's English production message.
 */

// force-dynamic: reads searchParams (?page) → Next 16 cannot statically generate
// a searchParams-reading page (ISR keys by pathname, not query →
// DYNAMIC_SERVER_USAGE 500 in prod `next start`; `next dev` masks it). Per-request
// SSR keeps reviews in HTML — this page's indexed content. (Trunk decision
// 2026-06-19.)
export const dynamic = 'force-dynamic';

const REVIEWS_PER_PAGE = 10;

type Params = { city: string; category: string; slug: string };
type SearchParams = { [key: string]: string | string[] | undefined };

// force-dynamic: the visitor's request is here (lib/api/visitor.ts).
const getCachedBySlug = cache(async (slug: string) =>
  getBySlug(slug, { visitor: await currentVisitor() }));

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>;
}): Promise<Metadata> {
  const { city, category, slug } = await params;

  let title = `Отзывы — ${slug}`;
  let description = `Отзывы о заведении в городе ${city}`;
  let canonical: string | null = null;
  let ogImageUrl: string | null = null;

  try {
    // The page's own checks, in its order: an unknown city/category or a
    // backend 404 render not-found.tsx, and the tab says the same.
    const [cityValid, categoryValid] = await Promise.all([
      validateCitySlug(city),
      validateCategorySlug(category),
    ]);
    if (!cityValid || !categoryValid) {
      return { title: NOT_FOUND_TITLE.establishment };
    }
    const [detail, meta] = await Promise.all([
      // Only the card's own 404 is «не найдено» — the body maps exactly that
      // one to notFound(); a 404 from anything else is an error there.
      getCachedBySlug(slug).catch((err: unknown) => {
        if (err instanceof ApiError && err.statusCode === 404) return null;
        throw err;
      }),
      getMetadata(),
    ]);
    if (!detail) return { title: NOT_FOUND_TITLE.establishment };
    const address = establishmentAddress(detail.establishment);
    const cityName =
      meta.cities.find((c) => c.slug === address.citySlug)?.name ??
      address.citySlug;
    const categoryName =
      meta.categories.find((c) => c.slug === address.categorySlug)?.name ??
      address.categorySlug;
    const lowerCategory = categoryName.toLowerCase();
    title = `Отзывы — ${detail.establishment.name}`;
    description = `Все отзывы о «${detail.establishment.name}» — ${lowerCategory} в городе ${cityName}. Оценки и мнения посетителей.`;
    canonical = `${address.path}/reviews`;
    ogImageUrl = detail.establishment.primary_image_url;
  } catch {
    // Backend hiccup — fall back to slug strings, skip the OG image and the
    // canonical (no card, no address to point at); the page body surfaces the
    // error boundary.
  }

  // canonical → clean /reviews on ALL pages (no ?page) per CAT-C-2.3, anchored on
  // the card's own address (establishmentAddress), not on the route segments
  // (F4 for the slug). robots is NOT overridden — reviews carry no filters, and
  // the global NOINDEX gate (root layout) governs pre-launch. metadataBase
  // promotes the relative path → absolute. title.template ('%s | Nirivio')
  // appends the brand suffix.
  return {
    title,
    description,
    ...(canonical ? { alternates: { canonical } } : {}),
    openGraph: {
      title,
      description,
      type: 'website',
      ...(ogImageUrl ? { images: [{ url: ogImageUrl, alt: title }] } : {}),
    },
    twitter: {
      title,
      description,
    },
  };
}

export default async function ReviewsPage({
  params,
  searchParams,
}: {
  params: Promise<Params>;
  searchParams: Promise<SearchParams>;
}) {
  const { city, category, slug } = await params;
  const sp = await searchParams;
  const page = parsePage(sp.page);

  // 1. Validate city + category slugs (React.cache dedups getMetadata across
  //    these calls + the getMetadata() below + generateMetadata).
  const [cityValid, categoryValid] = await Promise.all([
    validateCitySlug(city),
    validateCategorySlug(category),
  ]);
  if (!cityValid || !categoryValid) notFound();

  // 2. Establishment entity. ApiError 404 → notFound; other errors propagate.
  let detailResult;
  try {
    detailResult = await getCachedBySlug(slug);
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 404) notFound();
    throw err;
  }
  const { establishment } = detailResult;

  // 3. One address per card (as on the detail page): a known but foreign
  //    city/category sends the visitor on to the card's own /reviews, on the
  //    same page of the list.
  const address = establishmentAddress(establishment);
  const reviewsPath = `${address.path}/reviews`;
  if (address.path !== `/${city}/${category}/${slug}`) {
    return <MovedTo path={page > 1 ? `${reviewsPath}?page=${page}` : reviewsPath} />;
  }

  // 4. Paginated reviews + display metadata. A reviews failure is `null`, not
  //    an empty list: an empty list is a valid state («Пока нет отзывов»),
  //    while a failed fetch must say so (ReviewsRetry), not look like it.
  const [reviewsResult, meta] = await Promise.all([
    getReviews(slug, { page, limit: REVIEWS_PER_PAGE }, { visitor: await currentVisitor() })
      .catch(() => null),
    getMetadata(),
  ]);

  const { citySlug, categorySlug } = address;
  const cityName =
    meta.cities.find((c) => c.slug === citySlug)?.name ?? citySlug;
  const categoryName =
    meta.categories.find((c) => c.slug === categorySlug)?.name ?? categorySlug;
  const detailHref = address.path;
  const averageRating = establishment.average_rating;
  const label = ratingLabel(averageRating);
  // On a failed fetch the count comes from the card itself.
  const total = reviewsResult
    ? reviewsResult.pagination.total
    : establishment.review_count;

  return (
    <main className='mx-auto flex w-full max-w-3xl flex-1 flex-col gap-l p-l'>
      {/* Review JSON-LD (current page's reviews) — bound to the detail entity
          via @id/url. Not emitted for an empty list. */}
      {reviewsResult ? (
        <ReviewSchema
          establishment={establishment}
          reviews={reviewsResult.reviews}
          citySlug={citySlug}
          categorySlug={categorySlug}
        />
      ) : null}

      {/* Breadcrumbs — one level deeper than detail: …/{name → detail}/Отзывы */}
      <nav
        aria-label='Хлебные крошки'
        className='flex flex-wrap items-center gap-s text-caption-l text-muted-foreground'
      >
        <Link href='/' className='hover:text-foreground'>
          Главная
        </Link>
        <span aria-hidden='true'>/</span>
        <Link href={`/${citySlug}`} className='hover:text-foreground'>
          {cityName}
        </Link>
        <span aria-hidden='true'>/</span>
        <Link
          href={`/${citySlug}/${categorySlug}`}
          className='hover:text-foreground'
        >
          {categoryName.toLowerCase()}
        </Link>
        <span aria-hidden='true'>/</span>
        <Link href={detailHref} className='hover:text-foreground'>
          {establishment.name}
        </Link>
        <span aria-hidden='true'>/</span>
        <span aria-current='page' className='text-foreground'>
          Отзывы
        </span>
      </nav>

      {/* Header: title + rating summary (same helpers as ReviewCarousel) */}
      <header className='flex flex-col gap-s'>
        {/* wrap-anywhere: a long word in the name wraps on a phone instead of
            running past the screen (as the detail page's h1). */}
        <h1 className='text-display-s font-display wrap-anywhere'>
          Отзывы о «{establishment.name}»
        </h1>
        <div className='flex flex-wrap items-center gap-m'>
          {/* No reviews → no «0,0»: a 0-review card carries average_rating 0
              (same gate as the detail page, 86059f9). */}
          {averageRating != null && total > 0 ? (
            <span className='inline-flex items-center gap-s'>
              <span className='inline-flex size-10 items-center justify-center rounded-[var(--radius-s)] bg-success-status text-headline-m font-medium text-text-on-primary'>
                {formatRating(averageRating)}
              </span>
              {label ? (
                <span className='text-body-l text-foreground'>{label}</span>
              ) : null}
              <span className='text-body-m text-muted-foreground'>
                · {pluralizeReviews(total)}
              </span>
            </span>
          ) : (
            <span className='text-body-m text-muted-foreground'>
              {pluralizeReviews(total)}
            </span>
          )}
        </div>
      </header>

      {/* Review list (full content, clamp=false), graceful empty-state, or the
          failed-fetch notice with «Повторить» */}
      {!reviewsResult ? (
        <ReviewsRetry />
      ) : reviewsResult.reviews.length === 0 ? (
        <p className='rounded-[var(--radius-l)] border border-border bg-figma-bg-warm p-l text-body-m text-muted-foreground'>
          Пока нет отзывов. Будьте первым, кто оставит отзыв!
        </p>
      ) : (
        <div className='flex flex-col gap-m'>
          {reviewsResult.reviews.map((review) => (
            <ReviewCard key={review.id} review={review} clamp={false} />
          ))}
        </div>
      )}

      {reviewsResult ? (
        <CatalogPagination
          currentPage={reviewsResult.pagination.page}
          totalPages={reviewsResult.pagination.totalPages}
          basePath={reviewsPath}
          searchParams={{}}
        />
      ) : null}
    </main>
  );
}
