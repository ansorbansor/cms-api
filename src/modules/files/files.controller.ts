import {
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Request,
  Response,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { FilesService } from 'src/modules/files/files.service';
import { AuthGuard } from '@nestjs/passport';
import { FilePath } from 'src/utils/enums';

@ApiTags('Files')
@Controller({
  path: 'files',
  version: '1',
})
export class FilesController {
  constructor(private readonly filesService: FilesService) { }

  @ApiBearerAuth()
  @UseGuards(AuthGuard('jwt'))
  @Post('upload')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        const forbiddenExts = ['.html', '.htm', '.js', '.mjs', '.php', '.exe', '.sh', '.bat', '.cmd', '.svg'];
        const original = String(file?.originalname || '').toLowerCase();
        if (forbiddenExts.some((ext) => original.endsWith(ext))) {
          return cb(new Error('File type not allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadFile(@UploadedFile() file, @Request() request) {
    return this.filesService.uploadFile(
      file,
      request.user.id,
      FilePath.USER,
      'Other Files',
    );
  }

  @Get(':path')
  @ApiParam({ name: 'path', example: 'background.png' })
  async download(@Param('path') pathParam, @Response() response) {
    const pathMod = require('path');
    const safeName = pathMod.basename(String(pathParam || ''));
    if (!safeName || safeName.includes('..') || safeName !== String(pathParam || '')) {
      return response.status(400).send('Invalid file path');
    }
    let targetPath = safeName;

    let rootDir = './files';
    try {
      const fs = require('fs');
      let physicalPath = pathMod.join(process.cwd(), 'files', safeName);

      if (!fs.existsSync(physicalPath)) {
        const uploadPath = pathMod.join(process.cwd(), 'uploads', safeName);
        if (fs.existsSync(uploadPath)) {
          rootDir = './uploads';
          physicalPath = uploadPath;
        }
      }

      if (!fs.existsSync(physicalPath)) {
        const fileRecord = await this.filesService.getFiles(safeName);
        if (fileRecord && fileRecord.path) {
          const actualName = pathMod.basename(fileRecord.path);
          if (actualName) targetPath = actualName;
        }
      }
    } catch (e) {
      // Ignore if not found in DB
    }

    response.sendFile(targetPath, { root: rootDir }, (err) => {
      if (err) {
        if (!response.headersSent) {
          response.status(404).send('File not found');
        }
      }
    });
  }
}
