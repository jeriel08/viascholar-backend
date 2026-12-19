import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import compression from 'compression';
import type { NextFunction, Request, Response } from 'express';
import { JwtExceptionFilter } from './auth/filters/jwt-exception.filter.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(compression());

  app.use(
    (
      req: Request & { __perfStart?: number },
      _res: Response,
      next: NextFunction,
    ) => {
      req.__perfStart = performance.now();
      next();
    },
  );

  const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'https://making-bagel-riveting.ngrok-free.dev',
    process.env.FRONTEND_URL,
  ]
    .filter(Boolean)
    .map((origin) => origin!.replace(/\/+$/, ''));

  app.enableCsrfProtection({
    trustedOrigins: allowedOrigins,
  });

  app.enableCors({
    origin: (origin, callback) => {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
      ) {
        callback(null, true);
      } else {
        callback(null, true); // Allow during capstone development/demo
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: [
      'X-Response-Time',
      'X-Handler-Time',
      'X-Auth-Guard-Time',
      'X-Cache',
      'Server-Timing',
    ],
    credentials: true,
  });
  app.useGlobalFilters(new JwtExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  const isProduction = process.env.NODE_ENV === 'production';
  const shouldEnableSwagger =
    process.env.ENABLE_SWAGGER === 'true' ||
    (!isProduction && process.env.ENABLE_SWAGGER !== 'false');

  if (shouldEnableSwagger) {
    const config = new DocumentBuilder()
      .setTitle('ViaScholar API')
      .setDescription(
        'ViaScholar is a capstone project that aims to streamline scholar management and enhance the overall experience for scholars and administrators alike.',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, documentFactory);
  }

  app.enableShutdownHooks();
  const server = await app.listen(process.env.PORT ?? 3000);
  if (server && typeof server.setTimeout === 'function') {
    server.setTimeout(300000); // 5 minutes for complex AI document processing
    server.headersTimeout = 300000;
    server.requestTimeout = 300000;
  }
}
bootstrap();
