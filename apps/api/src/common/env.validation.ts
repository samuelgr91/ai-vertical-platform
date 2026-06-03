export function validateEnv(config: Record<string, unknown>) {
  const requiredVariables = [
    'NODE_ENV',
    'API_PORT',
    'API_PREFIX',
    'FRONTEND_URL',
    'JWT_SECRET',
    'DATABASE_URL',
    'AI_SERVICE_URL',
  ];

  for (const variable of requiredVariables) {
    if (!config[variable]) {
      throw new Error(`Missing environment variable: ${variable}`);
    }
  }

  return config;
}