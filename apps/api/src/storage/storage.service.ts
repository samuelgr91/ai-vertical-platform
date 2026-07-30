import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly storageType: string;

  // Local
  private readonly uploadDir: string;

  // R2 / S3
  private s3: S3Client | null = null;
  private readonly bucket: string;
  private readonly publicUrl: string;

  // Cloudinary
  private cloudinaryReady = false;

  constructor(configService: ConfigService) {
    this.storageType = configService.get<string>('STORAGE_TYPE') ?? 'local';
    this.uploadDir =
      configService.get<string>('STORAGE_PATH') ??
      path.resolve(process.cwd(), 'uploads');
    this.bucket = configService.get<string>('R2_BUCKET') ?? '';
    this.publicUrl = (configService.get<string>('R2_PUBLIC_URL') ?? '').replace(
      /\/$/,
      '',
    );

    if (this.storageType === 'cloudinary') {
      const cloudName = configService.get<string>('CLOUDINARY_CLOUD_NAME');
      const apiKey = configService.get<string>('CLOUDINARY_API_KEY');
      const apiSecret = configService.get<string>('CLOUDINARY_API_SECRET');
      if (!cloudName || !apiKey || !apiSecret) {
        this.logger.warn(
          'Cloudinary vars missing — falling back to local storage',
        );
        this.storageType = 'local';
      } else {
        cloudinary.config({
          cloud_name: cloudName,
          api_key: apiKey,
          api_secret: apiSecret,
        });
        this.cloudinaryReady = true;
        this.logger.log(`Storage: Cloudinary (cloud: ${cloudName})`);
      }
    } else if (this.storageType === 'r2') {
      const endpoint = configService.get<string>('R2_ENDPOINT');
      const accessKeyId = configService.get<string>('R2_ACCESS_KEY_ID') ?? '';
      const secretAccessKey =
        configService.get<string>('R2_SECRET_ACCESS_KEY') ?? '';
      if (!endpoint) {
        this.logger.warn('R2_ENDPOINT not set — falling back to local storage');
        this.storageType = 'local';
      } else {
        this.s3 = new S3Client({
          endpoint,
          region: 'auto',
          credentials: { accessKeyId, secretAccessKey },
        });
        this.logger.log(`Storage: Cloudflare R2 (bucket: ${this.bucket})`);
      }
    }

    if (this.storageType === 'local') {
      this.logger.log(`Storage: local (${this.uploadDir})`);
      fs.mkdir(this.uploadDir, { recursive: true }).catch(() => void 0);
    }
  }

  async saveFile(
    file: Express.Multer.File,
    tenantId: string,
  ): Promise<{ storagePath: string; publicUrl: string }> {
    const ext = path.extname(file.originalname);
    const unique = crypto.randomBytes(16).toString('hex');
    const filename = `${unique}${ext}`;

    // Cloudinary
    if (this.storageType === 'cloudinary' && this.cloudinaryReady) {
      const result = await new Promise<UploadApiResponse>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          { folder: tenantId, public_id: unique, resource_type: 'auto' },
          (error, res) => {
            if (error || !res)
              reject(
                error instanceof Error
                  ? error
                  : new Error(
                      error
                        ? 'Cloudinary rejected the upload'
                        : 'No response from Cloudinary',
                    ),
              );
            else resolve(res);
          },
        );
        stream.end(file.buffer);
      });
      this.logger.log(
        `Saved to Cloudinary: ${result.secure_url} (${file.size} bytes)`,
      );
      return { storagePath: result.public_id, publicUrl: result.secure_url };
    }

    // R2
    if (this.storageType === 'r2' && this.s3) {
      const key = `${tenantId}/${filename}`;
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: file.buffer,
          ContentType: file.mimetype,
        }),
      );
      const url = `${this.publicUrl}/${key}`;
      this.logger.log(`Saved to R2: ${url} (${file.size} bytes)`);
      return { storagePath: key, publicUrl: url };
    }

    // Local fallback
    const tenantDir = path.join(this.uploadDir, tenantId);
    await fs.mkdir(tenantDir, { recursive: true });
    await fs.writeFile(path.join(tenantDir, filename), file.buffer);
    const storagePath = `${tenantId}/${filename}`;
    this.logger.log(
      `Saved locally: /uploads/${storagePath} (${file.size} bytes)`,
    );
    return { storagePath, publicUrl: `/uploads/${storagePath}` };
  }

  async deleteFile(storagePath: string): Promise<void> {
    if (this.storageType === 'cloudinary' && this.cloudinaryReady) {
      await cloudinary.uploader
        .destroy(storagePath, { resource_type: 'auto' })
        .catch((err: unknown) =>
          this.logger.warn(`Cloudinary delete failed: ${String(err)}`),
        );
      return;
    }
    if (this.storageType === 'r2' && this.s3) {
      await this.s3
        .send(
          new DeleteObjectCommand({ Bucket: this.bucket, Key: storagePath }),
        )
        .catch((err: unknown) =>
          this.logger.warn(`R2 delete failed: ${String(err)}`),
        );
      return;
    }
    const fullPath = path.join(this.uploadDir, storagePath);
    await fs.unlink(fullPath).catch(() => void 0);
  }
}
