import asyncpg
from pgvector.asyncpg import register_vector
from app.config import get_settings

_pool: asyncpg.Pool | None = None


def _clean_db_url(url: str) -> str:
    """Strip Prisma-only query params (e.g. ?schema=public) that asyncpg rejects."""
    from urllib.parse import urlparse, urlencode, parse_qs, urlunparse
    parsed = urlparse(url)
    params = {k: v for k, v in parse_qs(parsed.query).items() if k not in ("schema",)}
    clean_query = urlencode({k: v[0] for k, v in params.items()})
    return urlunparse(parsed._replace(query=clean_query))


async def get_pool() -> asyncpg.Pool:
    global _pool
    if _pool is None:
        settings = get_settings()
        _pool = await asyncpg.create_pool(
            _clean_db_url(settings.DATABASE_URL),
            min_size=2,
            max_size=10,
            init=_init_conn,
        )
    return _pool


async def _init_conn(conn: asyncpg.Connection) -> None:
    await register_vector(conn)


async def close_pool() -> None:
    global _pool
    if _pool:
        await _pool.close()
        _pool = None
