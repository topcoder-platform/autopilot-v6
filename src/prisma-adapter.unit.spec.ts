import { PrismaPg } from '@prisma/adapter-pg';
import { createPostgresAdapter } from './prisma-adapter';

jest.mock('@prisma/adapter-pg', () => ({
  PrismaPg: jest.fn(),
}));

const mockedPrismaPg = PrismaPg as unknown as jest.Mock;

describe('createPostgresAdapter', () => {
  beforeEach(() => {
    mockedPrismaPg.mockClear();
  });

  it('points every connection at the URL schema, so raw SQL finds unqualified tables', async () => {
    const url =
      'postgresql://user:secret@db.example.com:5432/topcoder-services?schema=reviews';

    createPostgresAdapter(url);

    const [poolConfig, options] = mockedPrismaPg.mock.calls[0];
    expect(poolConfig.connectionString).toBe(url);
    expect(options).toEqual({ schema: 'reviews' });

    const client = { query: jest.fn().mockResolvedValue(undefined) };
    await poolConfig.onConnect(client);

    expect(client.query).toHaveBeenCalledWith(
      "SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident($1), false)",
      ['reviews'],
    );
  });

  it('leaves the connection alone when the URL names no schema', () => {
    const url =
      'postgresql://user:secret@db.example.com:5432/topcoder-services';

    createPostgresAdapter(url);

    expect(mockedPrismaPg).toHaveBeenCalledWith({ connectionString: url });
  });

  it('requires a connection URL', () => {
    expect(() => createPostgresAdapter(undefined)).toThrow(
      'A PostgreSQL connection URL is required',
    );
  });
});
