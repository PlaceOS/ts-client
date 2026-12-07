/**
 * Goal: `pageInfo` reads the pagination headers that the server sends, and ignores bad values.
 * Method: give it headers in the server format, and headers that are malformed.
 */
import { expect, test } from 'bun:test';
import { pageInfo } from '../src/core/pagination.ts';

test('reads the total and the offset of the next page', () => {
    const headers = new Headers({
        'X-Total-Count': '250',
        Link: '</api/engine/v2/zones?limit=100&offset=100>; rel="next"',
    });
    expect(pageInfo(headers)).toEqual({
        total: 250,
        next_offset: 100,
        next_page: { offset: 100 },
    });
    // A query value can have a comma. It does not end the link.
    const listed = new Headers({ Link: '</zones?zone_id=a,b&offset=100>; rel="next"' });
    expect(pageInfo(listed).next_offset).toBe(100);
});

test('gives null on the last page and for values that are not counts', () => {
    expect(pageInfo(new Headers({ 'X-Total-Count': '3' }))).toEqual({
        total: 3,
        next_offset: null,
        next_page: null,
    });
    const bad = new Headers({ 'X-Total-Count': '-1', Link: '</zones?offset=1.5>; rel="next"' });
    expect(pageInfo(bad)).toEqual({ total: null, next_offset: null, next_page: null });
    const other = new Headers({ Link: '</zones?offset=5>; rel="prev"' });
    expect(pageInfo(other)).toEqual({ total: null, next_offset: null, next_page: null });
    const empty = new Headers({ Link: '</zones?cursor=&limit=10>; rel="next"' });
    expect(pageInfo(empty).next_page).toBeNull();
    const none = new Headers({ Link: '</zones?limit=10>; rel="next"' });
    expect(pageInfo(none).next_page).toBeNull();
});

test('reads the cursor and the recurrence of the next page', () => {
    // The format of Staff API: a cursor in place of the offset.
    const cursor = new Headers({
        Link: '</api/staff/v1/bookings/?type=desk&cursor=MC4xNzk2&limit=100>; rel="next"',
    });
    expect(pageInfo(cursor)).toEqual({
        total: null,
        next_offset: null,
        next_page: { cursor: 'MC4xNzk2' },
    });
    // A page that ends in a recurring series keeps the offset and adds the recurrence.
    const series = new Headers({ Link: '</bookings?offset=100&recurrence=3>; rel="next"' });
    expect(pageInfo(series).next_page).toEqual({ offset: 100, recurrence: 3 });
});
