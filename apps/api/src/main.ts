import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as path from 'node:path';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  app.enableShutdownHooks();

  const configService = app.get(ConfigService);
  const webhookMaxBodyBytes = Number(
    configService.get<string>('WEBHOOK_MAX_BODY_BYTES', '262144'),
  );
  // Register this before Nest's defaults. With rawBody enabled, the parser
  // preserves the exact bytes needed by Meta's HMAC and rejects oversized JSON
  // before any controller/guard can persist or enqueue it.
  app.useBodyParser('json', { limit: webhookMaxBodyBytes });

  const apiPrefix = configService.get<string>('API_PREFIX') || 'api';
  const apiPort = Number(configService.get<string>('API_PORT') || 3000);
  const frontendUrl =
    configService.get<string>('FRONTEND_URL') || 'http://localhost:5173';

  app.setGlobalPrefix(apiPrefix);

  app.enableCors({
    origin: (origin, callback) => {
      const isLocalDevelopmentOrigin =
        configService.get<string>('NODE_ENV', 'development') !== 'production' &&
        /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin ?? '');
      if (!origin || isLocalDevelopmentOrigin || origin === frontendUrl) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Serve uploaded files statically at /uploads/*
  const uploadsDir =
    configService.get<string>('STORAGE_PATH') ??
    path.resolve(process.cwd(), 'uploads');
  app.useStaticAssets(uploadsDir, { prefix: '/uploads' });

  const swaggerConfig = new DocumentBuilder()
    .setTitle('AI Vertical Platform API')
    .setDescription('Core API for the AI Vertical Platform')
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();

  const swaggerDocument = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup(`${apiPrefix}/docs`, app, swaggerDocument);

  await app.listen(apiPort);

  console.log(`Core API running on http://localhost:${apiPort}/${apiPrefix}`);
  console.log(
    `Swagger docs running on http://localhost:${apiPort}/${apiPrefix}/docs`,
  );
}

void bootstrap();
