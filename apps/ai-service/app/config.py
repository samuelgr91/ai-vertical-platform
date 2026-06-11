from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    AI_SERVICE_HOST: str = "0.0.0.0"
    AI_SERVICE_PORT: int = 8000
    CORE_API_URL: str = "http://localhost:3000/api"

    OPENAI_API_KEY: str = ""
    OPENAI_EMBEDDING_MODEL: str = "text-embedding-3-small"
    OPENAI_CHAT_MODEL: str = "gpt-4o-mini"

    DATABASE_URL: str = ""
    INTERNAL_SERVICE_TOKEN: str = "dev-internal-token-change-in-production"


@lru_cache
def get_settings() -> Settings:
    return Settings()
