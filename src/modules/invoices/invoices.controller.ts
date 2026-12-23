import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  HttpStatus,
  HttpException,
  Req,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { InvoicesService } from './invoices.service';
import { UsersService } from '../users/users.service';
import { successResponse } from 'src/utils/responses';

@ApiTags('Invoices')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({ path: 'invoices', version: '1' })
export class InvoicesController {
  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly usersService: UsersService,
  ) {}

  private isSuperAdmin(user: any): boolean {
    return (
      user?.employeePosition?.grant_all_access === true ||
      user?.employee_position_id === 1 ||
      String(user?.employee_position_id) === '1' ||
      user?.employeePosition?.id === 1 ||
      String(user?.employeePosition?.id) === '1' ||
      user?.employee_position_id === 4 ||
      String(user?.employee_position_id) === '4' ||
      user?.employeePosition?.id === 4 ||
      String(user?.employeePosition?.id) === '4'
    );
  }

  private async assertInvoiceViewer(req: any) {
    const user = await this.usersService.findOneFull({ id: req.user?.id });
    const subRoles = Array.isArray(user?.sub_roles) ? user.sub_roles : [];
    if (
      this.isSuperAdmin(user) ||
      subRoles.includes('invoice_editor') ||
      subRoles.includes('invoice_viewer')
    ) {
      return user;
    }
    throw new HttpException(
      'Forbidden: Requires invoice_viewer or invoice_editor sub-role',
      HttpStatus.FORBIDDEN,
    );
  }

  private async assertInvoiceEditor(req: any) {
    const user = await this.usersService.findOneFull({ id: req.user?.id });
    const subRoles = Array.isArray(user?.sub_roles) ? user.sub_roles : [];
    if (this.isSuperAdmin(user) || subRoles.includes('invoice_editor')) {
      return user;
    }
    throw new HttpException(
      'Forbidden: Requires invoice_editor sub-role',
      HttpStatus.FORBIDDEN,
    );
  }

  @Get('anchor-columns')
  async getAnchorColumns(@Req() req: any) {
    await this.assertInvoiceViewer(req);
    const data = await this.invoicesService.getAnchorColumns();
    return successResponse(data, 'Daftar kolom sumber anchor penagihan berhasil dimuat');
  }

  @Get('gr-columns')
  async getGrColumns(@Req() req: any) {
    await this.assertInvoiceViewer(req);
    const data = await this.invoicesService.getAnchorColumns();
    return successResponse(data, 'Daftar kolom sumber anchor penagihan berhasil dimuat');
  }

  @Get('eligible-pos')
  async getEligiblePOs(
    @Req() req: any,
    @Query('search') search?: string,
    @Query('gr_column') grColumn?: string,
    @Query('anchor_column') anchorColumn?: string,
  ) {
    await this.assertInvoiceViewer(req);
    const col = anchorColumn || grColumn;
    const data = await this.invoicesService.getEligiblePOs(search, col);
    return successResponse(data, 'Daftar PO yang siap di-invoice berhasil dimuat');
  }

  @Get('history')
  async getInvoiceHistory(
    @Req() req: any,
    @Query('po_number') poNumber?: string,
    @Query('search') search?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    await this.assertInvoiceViewer(req);
    const data = await this.invoicesService.getInvoiceHistory(poNumber, search, startDate, endDate);
    return successResponse(data, 'Riwayat invoice berhasil dimuat');
  }

  @Get('export')
  async exportInvoicesExcel(
    @Req() req: any,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    await this.assertInvoiceViewer(req);
    const job = await this.invoicesService.queueExportInvoices(req.user, {
      status,
      search,
      start_date: startDate,
      end_date: endDate,
    });
    return successResponse(job, 'Export job queued successfully');
  }

  @Get('check-number')
  async checkInvoiceNumber(
    @Req() req: any,
    @Query('invoice_number') invoiceNumber: string,
    @Query('po_number') poNumber?: string,
  ) {
    await this.assertInvoiceViewer(req);
    const data = await this.invoicesService.checkInvoiceNumber(invoiceNumber, poNumber);
    return successResponse(data, 'Pemeriksaan nomor invoice resmi berhasil');
  }

  @Get('preview/:po_number')
  async getInvoicePreview(
    @Req() req: any,
    @Param('po_number') poNumber: string,
    @Query('invoice_date') invoiceDate?: string,
    @Query('invoice_number') invoiceNumber?: string,
    @Query('milestone_pct') milestonePct?: number,
    @Query('term_label') termLabel?: string,
    @Query('gr_column') grColumn?: string,
    @Query('anchor_column') anchorColumn?: string,
  ) {
    await this.assertInvoiceViewer(req);
    const col = anchorColumn || grColumn;
    const data = await this.invoicesService.getInvoicePreview(poNumber, {
      invoice_date: invoiceDate,
      invoice_number: invoiceNumber,
      milestone_pct: milestonePct ? Number(milestonePct) : undefined,
      term_label: termLabel,
      anchor_column: col,
      gr_column: col,
    });
    return successResponse(data, 'Preview invoice berhasil di-generate');
  }

  @Post('save')
  async saveInvoice(@Body() body: any, @Req() req: any) {
    await this.assertInvoiceEditor(req);
    const userId = req.user?.id;
    const data = await this.invoicesService.saveInvoice({
      ...body,
      anchor_column: body.anchor_column || body.gr_column,
      gr_column: body.anchor_column || body.gr_column,
      user_id: userId,
    });
    return successResponse(data, data?.message || 'Invoice berhasil disimpan ke riwayat');
  }

  @Delete('draft')
  async deleteDraft(@Req() req: any, @Query('invoice_number') invoiceNumber: string) {
    await this.assertInvoiceEditor(req);
    const data = await this.invoicesService.deleteDraft(invoiceNumber);
    return successResponse(data, data?.message || 'Draft invoice berhasil dihapus');
  }

  @Delete('draft/:invoiceNumber')
  async deleteDraftParam(@Req() req: any, @Param('invoiceNumber') invoiceNumber: string) {
    await this.assertInvoiceEditor(req);
    const data = await this.invoicesService.deleteDraft(invoiceNumber);
    return successResponse(data, data?.message || 'Draft invoice berhasil dihapus');
  }

  @Delete('record')
  async deleteInvoice(@Req() req: any, @Query('invoice_number') invoiceNumber: string) {
    await this.assertInvoiceEditor(req);
    const data = await this.invoicesService.deleteInvoice(invoiceNumber);
    return successResponse(data, data?.message || 'Invoice berhasil dihapus');
  }
}
