/** A longer `Link` header is not from this API. The parser ignores it. */
export const LINK_HEADER_LENGTH_MAX = 8_192;

/** The pagination data of a `query` response. */
export interface PageInfo {
    /** The `X-Total-Count` header: the number of results for all pages. */
    readonly total: number | null;
    /**
     * The `offset` of the next page, from the `Link` header. `null` on the last page, and when the
     * link gives the next page with a `cursor`.
     */
    readonly next_offset: number | null;
    /** The position of the next page, from the `Link` header. `null` on the last page. */
    readonly next_page: PagePosition | null;
}

/**
 * The query parameters that give the position of a page. `next()` of a reply sends the values of
 * the `Link` header in place of the values of the request.
 */
export const PAGE_KEYS = ['offset', 'cursor', 'recurrence'] as const;

/**
 * The position of a page. Staff API gives `cursor`, an opaque value, and sends `offset` only to
 * the clients that set it. `recurrence` is the position in a series of recurring bookings.
 */
export interface PagePosition {
    readonly offset?: number;
    readonly cursor?: string;
    readonly recurrence?: number;
}

/**
 * Reads the pagination headers of a `query` response. `next()` of the reply uses `next_page`
 * to request the next page.
 *
 * ```ts
 * const first = await zones.query({ limit: 100 });
 * if (first.ok) {
 *     const { total, next_offset } = pageInfo(first.value.headers);
 * }
 * ```
 */
export function pageInfo(headers: Headers): PageInfo {
    const next_page = parseNextPage(headers.get('link'));
    return {
        total: parseCount(headers.get('x-total-count')),
        // The server ignores `offset` when there is a `cursor`.
        next_offset: next_page?.cursor === undefined ? (next_page?.offset ?? null) : null,
        next_page,
    };
}

function parseCount(text: string | null): number | null {
    if (text === null) return null;
    const count = Number(text);
    if (Number.isSafeInteger(count) && count >= 0) return count;
    return null;
}

/**
 * The server sends `<path?query>; rel="next"`. Other links are ignored. A link without a position,
 * or with a position that is not valid, is not followed.
 */
function parseNextPage(header: string | null): PagePosition | null {
    if (header === null) return null;
    if (header.length > LINK_HEADER_LENGTH_MAX) return null;
    // A target can have commas, such as `?zone_id=a,b`, so a link ends at a comma after its `>`.
    for (const match of header.matchAll(/<([^>]*)>\s*;\s*rel="?next"?\s*(?:,|$)/g)) {
        const target = match[1] ?? '';
        // The target is often a path only. The base makes it a URL that `URL` can parse.
        if (!URL.canParse(target, 'http://base.invalid')) return null;
        const query = new URL(target, 'http://base.invalid').searchParams;
        const offset = query.get('offset');
        const cursor = query.get('cursor');
        const recurrence = query.get('recurrence');
        const position: { offset?: number; cursor?: string; recurrence?: number } = {};
        if (offset !== null) {
            const count = parseCount(offset);
            if (count === null) return null;
            position.offset = count;
        }
        if (cursor !== null) {
            if (cursor === '') return null;
            position.cursor = cursor;
        }
        if (recurrence !== null) {
            const count = parseCount(recurrence);
            if (count === null) return null;
            position.recurrence = count;
        }
        if (position.offset === undefined && position.cursor === undefined) return null;
        return position;
    }
    return null;
}
