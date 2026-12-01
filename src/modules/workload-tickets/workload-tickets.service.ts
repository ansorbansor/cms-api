import { HttpStatus, Injectable, HttpException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, getManager, IsNull, In, Brackets } from 'typeorm';
import { WorkloadTicket } from 'src/entities/workload-ticket.entity';
import { Milestone } from 'src/entities/milestone.entity';
import { WorkloadTask } from 'src/entities/workload-task.entity';
import { Site } from 'src/entities/site.entity';
import { PurchaseOrder } from 'src/entities/purchase-order.entity';
import { WorkloadTaskAttachment } from 'src/entities/workload-task-attachment.entity';
import { FileEntity } from 'src/entities/file.entity';
import { failedResponse, successResponse } from 'src/utils/responses';
import { User } from 'src/entities/user.entity';
import moment from 'moment';
import axios from 'axios';
import * as xlsx from 'xlsx';
import * as fs from 'fs';
import * as path from 'path';
import { exportUniqueId } from 'src/utils/encryption-helper';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { Absence } from 'src/entities/absence.entity';
import { DistanceTracking } from '../distance-tracking/entities/distance-tracking.entity';
import { WorkloadTicketPoHistory } from 'src/entities/workload-ticket-po-history.entity';
import { ExportJob } from 'src/entities/export-job.entity';
import * as async from 'async';

@Injectable()
export class WorkloadTicketsService implements OnModuleInit {
  private exportQueue: async.QueueObject<any>;

  async onModuleInit() {
    try {
      const manager = getManager();
      await manager.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS sub_roles jsonb DEFAULT '[]'::jsonb;
      `);
    } catch (e) {
      console.error('Failed to run sub_roles column migration', e);
    }
  }

  constructor(
    @InjectRepository(WorkloadTicket)
    private ticketRepo: Repository<WorkloadTicket>,
    @InjectRepository(Milestone)
    private milestoneRepo: Repository<Milestone>,
    @InjectRepository(WorkloadTask)
    private taskRepo: Repository<WorkloadTask>,
    @InjectRepository(Site)
    private siteRepo: Repository<Site>,
    @InjectRepository(PurchaseOrder)
    private poRepo: Repository<PurchaseOrder>,
    @InjectRepository(WorkloadTaskAttachment)
    private attachmentRepo: Repository<WorkloadTaskAttachment>,
    @InjectRepository(FileEntity)
    private fileRepo: Repository<FileEntity>,
    @InjectRepository(Absence)
    private absenceRepo: Repository<Absence>,
    @InjectRepository(DistanceTracking)
    private distanceTrackingRepo: Repository<DistanceTracking>,
    @InjectRepository(WorkloadTicketPoHistory)
    private poHistoryRepo: Repository<WorkloadTicketPoHistory>,
    @InjectRepository(ExportJob)
    private exportJobRepo: Repository<ExportJob>,
    private whatsappService: WhatsappService,
  ) {
    this.exportQueue = async.queue(async (jobId: string, callback: any) => {
      try {
        await this.processExportJob(jobId);
        callback();
      } catch (err) {
        callback(err);
      }
    }, 1);
  }

  async queueExportWorkloadTickets(user: any, query: any): Promise<ExportJob> {
    const job = this.exportJobRepo.create({
      user_id: user?.id,
      type: 'WORKLOAD_TICKETS',
      status: 'PENDING',
      payload: JSON.stringify(query),
    });
    await this.exportJobRepo.save(job);

    this.exportQueue.push(job.id);
    return job;
  }

  private async processExportJob(jobId: string): Promise<void> {
    const job = await this.exportJobRepo.findOne(jobId);
    if (!job) return;

    job.status = 'PROCESSING';
    await this.exportJobRepo.save(job);

    try {
      const query = JSON.parse(job.payload || '{}');
      const filePath = await this.exportWorkloadTickets(query);

      job.status = 'COMPLETED';
      job.file_path = filePath;
      await this.exportJobRepo.save(job);
    } catch (err: any) {
      console.error(`Error processing export job ${jobId}:`, err);
      job.status = 'FAILED';
      job.error_message = err?.message || 'Export failed';
      await this.exportJobRepo.save(job);
    }
  }

  async create(siteId: number, userId: number, poIds: number[] = [], templateId?: number, jobCategory?: string): Promise<WorkloadTicket> {
    const site = await this.siteRepo.findOne(siteId);
    if (!site) throw failedResponse(HttpStatus.BAD_REQUEST, 'Site not found');

    const dateStr = moment().format('YYMMDD');
    const existingCount = await this.ticketRepo.count({
      where: { site_id: siteId }
    });

    const sequence = String(existingCount + 1).padStart(4, '0');
    const ticket_id = `${dateStr}_${site.code}-${sequence}`;

    const newTicket = this.ticketRepo.create({
      site_id: siteId,
      created_by: userId,
      status: 'Pending',
      ticket_id: ticket_id,
      job_category: jobCategory,
      created_at: new Date()
    });

    const savedTicket = await this.ticketRepo.save(newTicket);

    if (poIds && poIds.length > 0) {
      const pos = await this.poRepo.findByIds(poIds);
      for (const po of pos) {
        if (Number(po.site_id) === Number(siteId)) {
          po.workload_ticket_id = savedTicket.id as any;
          if (!po.actual_work_date) {
            po.actual_work_date = new Date();
          }
          await this.poRepo.save(po);

          // Log History for initial PO
          await this.poHistoryRepo.save(this.poHistoryRepo.create({
            workload_ticket_id: savedTicket.id as any,
            po_id: po.id as any,
            action: 'Attached',
            old_amount: 0,
            new_amount: po.line_amount,
            created_by: userId,
          }));
        }
      }
    }

    if (templateId) {
      await this.copyMilestones(savedTicket.id, templateId);
    }

    return savedTicket;
  }

  async createTemplate(name: string, userId: number): Promise<WorkloadTicket> {
    const newTemplate = this.ticketRepo.create({
      template_name: name,
      is_template: true,
      created_by: userId,
      status: 'Pending',
      created_at: new Date()
    });
    return this.ticketRepo.save(newTemplate);
  }

  async findAllTemplates(): Promise<WorkloadTicket[]> {
    return this.ticketRepo.find({
      where: { is_template: true },
      order: { created_at: 'DESC' }
    });
  }

  async updateJobCategory(id: number, jobCategory: string): Promise<WorkloadTicket> {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) {
      throw failedResponse(HttpStatus.NOT_FOUND, 'Workload ticket not found');
    }
    ticket.job_category = jobCategory;
    return this.ticketRepo.save(ticket);
  }

  async updateSite(id: number, siteId: number): Promise<WorkloadTicket> {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) {
      throw failedResponse(HttpStatus.NOT_FOUND, 'Workload ticket not found');
    }
    ticket.site_id = siteId;
    return this.ticketRepo.save(ticket);
  }

  async addPurchaseOrders(ticketId: number, poIds: number[], userId?: number): Promise<void> {
    const ticket = await this.ticketRepo.findOne(ticketId);
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Workload ticket not found');

    if (poIds && poIds.length > 0) {
      const pos = await this.poRepo.findByIds(poIds);
      for (const po of pos) {
        if (po.site_id === ticket.site_id) {
          po.workload_ticket_id = ticket.id as any;
          if (!po.actual_work_date) {
            po.actual_work_date = new Date();
          }
          await this.poRepo.save(po);

          // Log History
          await this.poHistoryRepo.save(this.poHistoryRepo.create({
            workload_ticket_id: ticket.id as any,
            po_id: po.id as any,
            action: 'Attached',
            old_amount: 0,
            new_amount: po.line_amount,
            created_by: userId,
          }));
        }
      }
    }
  }

  async removePurchaseOrder(ticketId: number, poId: number, userId?: number): Promise<void> {
    const po = await this.poRepo.findOne(poId);
    if (!po) throw failedResponse(HttpStatus.NOT_FOUND, 'Purchase order not found');
    if (po.workload_ticket_id !== ticketId) throw failedResponse(HttpStatus.BAD_REQUEST, 'PO is not attached to this ticket');

    const oldAmount = po.line_amount;
    po.workload_ticket_id = null;
    await this.poRepo.save(po);

    // Log History
    await this.poHistoryRepo.save(this.poHistoryRepo.create({
      workload_ticket_id: ticketId,
      po_id: poId,
      action: 'Detached',
      old_amount: oldAmount,
      new_amount: 0,
      created_by: userId,
    }));
  }

  async getPoHistory(ticketId: number): Promise<any> {
    const ticket = await this.ticketRepo.findOne(ticketId);
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Workload ticket not found');

    const history = await this.poHistoryRepo.createQueryBuilder('history')
      .leftJoinAndSelect('history.purchase_order', 'po')
      .leftJoinAndSelect('history.created_by_user', 'user')
      .where('history.workload_ticket_id = :ticketId', { ticketId })
      .orderBy('history.created_at', 'DESC')
      .getMany();
      
    // Dynamically generate unique_id for POs, exactly like findAll
    const mappedHistory = history.map(h => {
      if (h.purchase_order) {
        const createdAtStr = moment(h.purchase_order.created_at).format('YYYY-MM-DD HH:mm:ss');
        h.purchase_order = {
          ...h.purchase_order,
          unique_id: exportUniqueId(h.purchase_order.id, createdAtStr)
        } as any;
      }
      return h;
    });
      
    // Calculate total currently attached amount
    const attachedPos = await this.poRepo.find({ where: { workload_ticket_id: ticketId } });
    const totalAmount = attachedPos.reduce((sum, po) => sum + Number(po.line_amount || 0), 0);

    return { history: mappedHistory, totalAmount };
  }

  async findAll(query: any = {}): Promise<{ data: WorkloadTicket[], total: number }> {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const search = query.search || '';
    const customer_id = query.customer_id;
    const project_id = query.project_id;
    const job_category = query.job_category;

    const qb = this.ticketRepo.createQueryBuilder('wt')
      .leftJoinAndSelect('wt.site', 'site')
      .leftJoinAndSelect('wt.created_by_user', 'created_by_user')
      .leftJoinAndSelect('wt.purchase_orders', 'purchase_orders')
      .leftJoinAndSelect('purchase_orders.customer', 'customer')
      .leftJoinAndSelect('purchase_orders.project', 'project')
      .leftJoinAndSelect('wt.milestones', 'milestones')
      .leftJoinAndSelect('milestones.tasks', 'tasks')
      .leftJoinAndSelect('tasks.assigned_to_user', 'assigned_to_user')
      .leftJoinAndSelect('tasks.evidence_file', 'evidence_file')
      .leftJoinAndSelect('tasks.attachments', 'attachments')
      .leftJoinAndSelect('attachments.file', 'att_file')
      .leftJoinAndSelect('tasks.assigned_multiple', 'assigned_multiple')
      .where('wt.is_template = false')
      .orderBy('wt.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (search) {
      const terms = String(search)
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      if (terms.length > 0) {
        qb.andWhere(
          new Brackets((subQb) => {
            terms.forEach((term, idx) => {
              const paramKey = `search_${idx}`;
              const condition = `(wt.ticket_id ILIKE :${paramKey} OR site.name ILIKE :${paramKey} OR site.code ILIKE :${paramKey} OR purchase_orders.po_number ILIKE :${paramKey})`;
              if (idx === 0) {
                subQb.where(condition, { [paramKey]: `%${term}%` });
              } else {
                subQb.orWhere(condition, { [paramKey]: `%${term}%` });
              }
            });
          }),
        );
      }
    }

    if (customer_id) {
      const customers = customer_id.split(',');
      qb.andWhere('purchase_orders.id IS NOT NULL')
        .andWhere('customer.name IN (SELECT name FROM customers WHERE id IN (:...customers))', { customers });
    }

    if (project_id) {
      const projects = project_id.split(',');
      qb.andWhere('purchase_orders.id IS NOT NULL')
        .andWhere('project.name IN (SELECT name FROM projects WHERE id IN (:...projects))', { projects });
    }

    if (job_category) {
      const categories = job_category.split(',');
      qb.andWhere('wt.job_category IN (:...categories)', { categories });
    }

    const [data, total] = await qb.getManyAndCount();

    if (data && data.length > 0) {
      data.forEach(ticket => {
        if (ticket.purchase_orders) {
          ticket.purchase_orders = ticket.purchase_orders.map(po => {
            const createdAtStr = (po as any).createdAtParseDate || moment(po.created_at).format('YYYY-MM-DD HH:mm:ss');
            return {
              ...po,
              unique_id: exportUniqueId(po.id, createdAtStr)
            } as any;
          });
        }
      });
    }

    return { data, total };
  }

  async getSummary(query: any = {}): Promise<any> {
    const search = query.search || '';
    const customer_id = query.customer_id;
    const project_id = query.project_id;
    const job_category = query.job_category;

    const buildBaseQb = (alias: string) => {
      const qb = this.ticketRepo.createQueryBuilder(alias)
        .leftJoin(`${alias}.site`, 'site')
        .leftJoin(`${alias}.purchase_orders`, 'purchase_orders')
        .leftJoin('purchase_orders.customer', 'customer')
        .leftJoin('purchase_orders.project', 'project')
        .where(`${alias}.is_template = false`);
      
      if (search) {
        qb.andWhere(`(${alias}.ticket_id ILIKE :search OR site.name ILIKE :search OR site.code ILIKE :search OR purchase_orders.po_number ILIKE :search)`, { search: `%${search}%` });
      }
      if (customer_id) {
        const customers = customer_id.split(',');
        qb.andWhere('customer.name IN (SELECT name FROM customers WHERE id IN (:...customers))', { customers });
      }
      if (project_id) {
        const projects = project_id.split(',');
        qb.andWhere('project.name IN (SELECT name FROM projects WHERE id IN (:...projects))', { projects });
      }
      if (job_category) {
        const categories = job_category.split(',');
        qb.andWhere(`${alias}.job_category IN (:...categories)`, { categories });
      }
      return qb;
    };

    const qbCreator = buildBaseQb('wt')
      .leftJoin('wt.created_by_user', 'created_by_user')
      .select('wt.id', 'id')
      .addSelect('wt.ticket_id', 'ticket_id')
      .addSelect('wt.status', 'status')
      .addSelect('wt.updated_at', 'updated_at')
      .addSelect('COALESCE(created_by_user.name, created_by_user.nik, \'System\')', 'creator');

    const rawTickets = await qbCreator.getRawMany();

    const uniqueTicketsMap = new Map();
    for (const row of rawTickets) {
      if (!uniqueTicketsMap.has(row.id)) {
        uniqueTicketsMap.set(row.id, {
          id: row.id,
          ticket_id: row.ticket_id,
          status: row.status,
          updated_at: row.updated_at,
          creator: row.creator
        });
      }
    }
    const uniqueTickets = Array.from(uniqueTicketsMap.values());

    let totalTickets = uniqueTickets.length;
    let completedTickets = 0;
    let inProgressTickets = 0;
    let pendingTickets = 0;

    const totalTicketsList = [];
    const completedTicketsList = [];
    const inProgressTicketsList = [];
    const pendingTicketsList = [];

    uniqueTickets.forEach(t => {
      const tItem = { id: t.id, ticket_id: t.ticket_id, creator: t.creator, status: t.status, updated_at: t.updated_at };
      totalTicketsList.push(tItem);
      if (t.status === 'Completed' || t.status === 'Confirmed Finished') {
        completedTickets++;
        completedTicketsList.push(tItem);
      } else if (t.status === 'In Progress') {
        inProgressTickets++;
        inProgressTicketsList.push(tItem);
      } else {
        pendingTickets++;
        pendingTicketsList.push(tItem);
      }
    });

    const ticketsByCreator: { name: string, count: number, tickets: any[] }[] = [];
    const inProgressByCreator: { name: string, count: number, tickets: any[] }[] = [];
    const pendingByCreator: { name: string, count: number, tickets: any[] }[] = [];
    const completedByCreator: { name: string, count: number, tickets: any[] }[] = [];

    const addTicket = (arr: { name: string, count: number, tickets: any[] }[], ticket: any) => {
      let found = arr.find(x => x.name === ticket.creator);
      if (found) {
        found.count++;
        found.tickets.push({ id: ticket.id, ticket_id: ticket.ticket_id });
      } else {
        arr.push({ name: ticket.creator, count: 1, tickets: [{ id: ticket.id, ticket_id: ticket.ticket_id }] });
      }
    };

    uniqueTickets.forEach(t => {
       addTicket(ticketsByCreator, t);
       if (t.status === 'Completed' || t.status === 'Confirmed Finished') {
         addTicket(completedByCreator, t);
       } else if (t.status === 'In Progress') {
         addTicket(inProgressByCreator, t);
       } else {
         addTicket(pendingByCreator, t);
       }
    });

    ticketsByCreator.sort((a,b) => b.count - a.count);
    inProgressByCreator.sort((a,b) => b.count - a.count);
    pendingByCreator.sort((a,b) => b.count - a.count);
    completedByCreator.sort((a,b) => b.count - a.count);

    // 3. Total Active Tasks
    const qbTasks = buildBaseQb('wt')
      .leftJoin('wt.milestones', 'milestones')
      .leftJoin('milestones.tasks', 'tasks')
      .andWhere('tasks.status = :taskStatus', { taskStatus: 'In Progress' })
      .select('COUNT(DISTINCT tasks.id)', 'count');
    const tasksCountRaw = await qbTasks.getRawOne();
    const totalActiveTasks = Number(tasksCountRaw?.count || 0);

    return {
      totalTickets,
      completedTickets,
      inProgressTickets,
      pendingTickets,
      totalTicketsList,
      completedTicketsList,
      inProgressTicketsList,
      pendingTicketsList,
      ticketsByCreator,
      inProgressByCreator,
      pendingByCreator,
      completedByCreator,
      totalActiveTasks
    };
  }

  
  async getMismatchedPos(): Promise<any[]> {
    const query = `
      SELECT 
        po.id as po_id, 
        po.po_number, 
        po.unique_id, 
        po.item_description as po_name,
        po.line_amount as po_amount,
        po.site_id as po_site_id, 
        po_site.code as po_site_code,
        wt.site_id as wt_site_id, 
        wt_site.name as wt_site_name,
        wt.ticket_id as wt_ticket_id,
        wt.id as workload_ticket_id
      FROM purchase_orders po
      INNER JOIN workload_tickets wt ON po.workload_ticket_id = wt.id
      LEFT JOIN sites po_site ON po.site_id = po_site.id
      LEFT JOIN sites wt_site ON wt.site_id = wt_site.id
      WHERE po.site_id != wt.site_id
    `;
    const result = await getManager().query(query);
    console.log('mismatched-pos query result:', result);
    return result;
  }

  async detachMismatchedPos(poIds: number[], userId: number): Promise<void> {
    for (const poId of poIds) {
      const po = await this.poRepo.findOne(poId);
      if (po && po.workload_ticket_id) {
        const ticketId = po.workload_ticket_id;
        const oldAmount = po.line_amount || 0;
        
        po.workload_ticket_id = null;
        await this.poRepo.save(po);

        // Log History
        await this.poHistoryRepo.save(this.poHistoryRepo.create({
          workload_ticket_id: ticketId,
          po_id: poId,
          action: 'Detached',
          old_amount: oldAmount,
          new_amount: 0,
          created_by: userId,
        }));
      }
    }
  }

async getUnassignedPos(siteId: number): Promise<any[]> {
    const pos = await this.poRepo.find({
      where: { site_id: siteId, workload_ticket_id: IsNull() },
      relations: ['site'],
      order: { created_at: 'DESC' }
    });
    return pos.map(po => {
      const createdAtStr = po.createdAtParseDate || moment(po.created_at).format('YYYY-MM-DD HH:mm:ss');
      return {
        ...po,
        unique_id: exportUniqueId(po.id, createdAtStr)
      };
    });
  }

  async getGlobalUnassignedPos(): Promise<any[]> {
    const query = `
      SELECT 
          po.id AS po_id,
          po.po_number,
          po.unique_id,
          po.line_amount AS po_amount,
          wt.id AS workload_ticket_internal_id, 
          wt.ticket_id AS ticket_code,
          s.name AS site_name,
          s.code AS site_code
      FROM purchase_orders po
      JOIN workload_tickets wt ON po.site_id = wt.site_id
      LEFT JOIN sites s ON s.id = wt.site_id
      WHERE po.workload_ticket_id IS NULL
      AND po.deleted_at IS NULL
      AND wt.deleted_at IS NULL
      AND wt.is_template = false
      ORDER BY wt.id DESC;
    `;
    const pos = await this.poRepo.query(query);
    return pos;
  }

  async getMyTaskNames(userId: number): Promise<string[]> {
    const qb = this.taskRepo.createQueryBuilder('task')
      .select('DISTINCT task.name', 'name')
      .leftJoin('task.assigned_multiple', 'assigned_multiple_filter')
      .leftJoin('task.milestone', 'milestone')
      .leftJoin('milestone.workload_ticket', 'workload_ticket')
      .where('(task.assigned_to = :userId OR assigned_multiple_filter.id = :userId)', { userId })
      .andWhere('workload_ticket.is_template = false')
      .orderBy('name', 'ASC');

    const result = await qb.getRawMany();
    return result.map(r => r.name).filter(Boolean);
  }

  async getMyTaskRegions(userId: number): Promise<string[]> {
    const qb = this.taskRepo.createQueryBuilder('task')
      .select('DISTINCT po_region.name', 'name')
      .leftJoin('task.assigned_multiple', 'assigned_multiple_filter')
      .leftJoin('task.milestone', 'milestone')
      .leftJoin('milestone.workload_ticket', 'workload_ticket')
      .leftJoin('workload_ticket.purchase_orders', 'purchase_orders')
      .leftJoin('purchase_orders.region', 'po_region')
      .where('(task.assigned_to = :userId OR assigned_multiple_filter.id = :userId)', { userId })
      .andWhere('workload_ticket.is_template = false')
      .andWhere('po_region.name IS NOT NULL')
      .andWhere("po_region.name != ''")
      .andWhere("po_region.name != '-'")
      .orderBy('name', 'ASC');

    const result = await qb.getRawMany();
    return result.map(r => r.name).filter(Boolean);
  }

  async getMyTaskStatuses(userId: number): Promise<string[]> {
    const qb = this.taskRepo.createQueryBuilder('task')
      .select('DISTINCT task.status', 'status')
      .leftJoin('task.assigned_multiple', 'assigned_multiple_filter')
      .leftJoin('task.milestone', 'milestone')
      .leftJoin('milestone.workload_ticket', 'workload_ticket')
      .where('(task.assigned_to = :userId OR assigned_multiple_filter.id = :userId)', { userId })
      .andWhere('workload_ticket.is_template = false')
      .andWhere('task.status IS NOT NULL')
      .orderBy('status', 'ASC');

    const result = await qb.getRawMany();
    const fetched = result.map(r => r.status).filter(Boolean);
    const standard = ['Pending', 'In Progress', 'Review Customer', 'Completed', 'Issue', 'No Need'];
    return Array.from(new Set([...standard, ...fetched]));
  }

  async getMyTasks(userId: number, query: any = {}): Promise<{ data: WorkloadTask[], total: number }> {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const search = query.search || '';
    const taskName = query.taskName || '';
    const region = query.region || '';
    const status = query.status || '';

    const qb = this.taskRepo.createQueryBuilder('task')
      .leftJoinAndSelect('task.milestone', 'milestone')
      .leftJoinAndSelect('milestone.workload_ticket', 'workload_ticket')
      .leftJoinAndSelect('workload_ticket.purchase_orders', 'purchase_orders')
      .leftJoinAndSelect('purchase_orders.region', 'po_region')
      .leftJoinAndSelect('workload_ticket.site', 'site')
      .leftJoinAndSelect('task.evidence_file', 'evidence_file')
      .leftJoinAndSelect('task.attachments', 'attachments')
      .leftJoinAndSelect('attachments.file', 'att_file')
      .leftJoinAndSelect('task.assigned_multiple', 'assigned_multiple')
      .leftJoin('task.assigned_multiple', 'assigned_multiple_filter')
      .where('(task.assigned_to = :userId OR assigned_multiple_filter.id = :userId)', { userId })
      .andWhere('workload_ticket.is_template = false')
      .orderBy('task.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (search) {
      qb.andWhere('workload_ticket.ticket_id ILIKE :search', { search: `%${search}%` });
    }

    if (taskName) {
      qb.andWhere('task.name = :taskName', { taskName });
    }

    if (region) {
      qb.andWhere('(po_region.name = :region OR CAST(po_region.id AS TEXT) = :region)', { region });
    }

    if (status) {
      qb.andWhere('task.status = :status', { status });
    }

    const [data, total] = await qb.getManyAndCount();

    // Inject the previous task for Pending tasks
    for (const task of data) {
      if (task.status === 'Pending' && task.milestone?.workload_ticket_id) {
        const prevTask = await this.taskRepo.createQueryBuilder('ptask')
          .leftJoinAndSelect('ptask.assigned_to_user', 'user')
          .leftJoinAndSelect('ptask.assigned_multiple', 'p_assigned_multiple')
          .leftJoin('ptask.milestone', 'pmilestone')
          .where('pmilestone.workload_ticket_id = :ticketId', { ticketId: task.milestone.workload_ticket_id })
          .andWhere('(pmilestone.order_index < :mIndex OR (pmilestone.order_index = :mIndex AND ptask.task_order_index < :tIndex))', {
            mIndex: task.milestone.order_index,
            tIndex: task.task_order_index
          })
          .orderBy('pmilestone.order_index', 'DESC')
          .addOrderBy('ptask.task_order_index', 'DESC')
          .getOne();

        if (prevTask) {
          (task as any).previous_task = prevTask;
        }
      }
    }

    return { data, total };
  }

  async exportMyTasks(userId: number, query: any = {}): Promise<string> {
    const search = query.search || '';
    const taskName = query.taskName || '';
    const region = query.region || '';
    const status = query.status || '';

    const qb = this.taskRepo.createQueryBuilder('task')
      .leftJoinAndSelect('task.milestone', 'milestone')
      .leftJoinAndSelect('milestone.workload_ticket', 'workload_ticket')
      .leftJoinAndSelect('workload_ticket.purchase_orders', 'purchase_orders')
      .leftJoinAndSelect('purchase_orders.region', 'po_region')
      .leftJoinAndSelect('workload_ticket.site', 'site')
      .leftJoinAndSelect('task.evidence_file', 'evidence_file')
      .leftJoinAndSelect('task.attachments', 'attachments')
      .leftJoinAndSelect('attachments.file', 'att_file')
      .leftJoinAndSelect('task.assigned_to_user', 'assigned_user')
      .leftJoinAndSelect('task.assigned_multiple', 'assigned_multiple')
      .leftJoin('task.assigned_multiple', 'assigned_multiple_filter')
      .where('(task.assigned_to = :userId OR assigned_multiple_filter.id = :userId)', { userId })
      .andWhere('workload_ticket.is_template = false')
      .orderBy('task.created_at', 'DESC');

    if (search) {
      qb.andWhere('workload_ticket.ticket_id ILIKE :search', { search: `%${search}%` });
    }

    if (taskName) {
      qb.andWhere('task.name = :taskName', { taskName });
    }

    if (region) {
      qb.andWhere('(po_region.name = :region OR CAST(po_region.id AS TEXT) = :region)', { region });
    }

    if (status) {
      qb.andWhere('task.status = :status', { status });
    }

    const data = await qb.getMany();

    const rows = data.map((task, idx) => {
      const pos = task.milestone?.workload_ticket?.purchase_orders || [];
      const poNumbers = pos.map((p: any) => p.po_number).filter(Boolean).join(', ') || '-';
      const regions = [...new Set(pos.map((p: any) => p.region?.name).filter(Boolean))].join(', ') || '-';

      let aging = '-';
      if (task.status === 'In Progress' && task.in_progress_at) {
        const durationMs = Date.now() - new Date(task.in_progress_at).getTime();
        const durationHours = Math.floor(durationMs / (1000 * 60 * 60));
        if (durationHours < 24) {
          aging = `${durationHours} jam`;
        } else {
          const days = Math.floor(durationHours / 24);
          const remainingHours = durationHours % 24;
          aging = `${days}h ${remainingHours}j`;
        }
      }

      const attNames = (task.attachments || []).map((a: any) => a.file?.name).filter(Boolean).join(', ');

      return {
        'No': idx + 1,
        'Ticket ID': task.milestone?.workload_ticket?.ticket_id || '-',
        'Region': regions,
        'PO Numbers': poNumbers,
        'Task Name': task.name || '-',
        'Site Name': task.milestone?.workload_ticket?.site?.name || '-',
        'Site Code': task.milestone?.workload_ticket?.site?.code || '-',
        'Milestone': task.milestone?.name || '-',
        'Deadline': task.deadline ? moment(task.deadline).format('YYYY-MM-DD') : '-',
        'Status': task.status || '-',
        'Aging': aging,
        'Notes / Watermark': task.watermark_notes || '-',
        'Evidence File': task.evidence_file?.name || '-',
        'Attachments': attNames || '-',
        'Created At': task.created_at ? moment(task.created_at).format('YYYY-MM-DD HH:mm') : '-',
      };
    });

    const workSheet = xlsx.utils.json_to_sheet(rows);
    workSheet['!cols'] = [
      { wch: 6 },
      { wch: 35 },
      { wch: 22 },
      { wch: 25 },
      { wch: 25 },
      { wch: 25 },
      { wch: 15 },
      { wch: 20 },
      { wch: 14 },
      { wch: 16 },
      { wch: 12 },
      { wch: 30 },
      { wch: 25 },
      { wch: 30 },
      { wch: 18 },
    ];

    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, workSheet, 'My Tasks');

    const exportsDir = path.resolve('./exports');
    if (!fs.existsSync(exportsDir)) {
      fs.mkdirSync(exportsDir);
    }

    const fileName = `MyTasks-${Date.now()}.xlsx`;
    const filePath = path.join(exportsDir, fileName);
    xlsx.writeFile(wb, filePath, { compression: true });

    return filePath;
  }

  async exportWorkloadTickets(query: any = {}): Promise<string> {
    const search = query.search || '';
    const customer_id = query.customer_id;
    const project_id = query.project_id;
    const job_category = query.job_category;
    const task_columns = query.task_columns;

    const qb = this.ticketRepo.createQueryBuilder('wt')
      .leftJoinAndSelect('wt.site', 'site')
      .leftJoinAndSelect('wt.created_by_user', 'created_by_user')
      .leftJoinAndSelect('wt.purchase_orders', 'purchase_orders')
      .leftJoinAndSelect('purchase_orders.customer', 'customer')
      .leftJoinAndSelect('purchase_orders.project', 'project')
      .leftJoinAndSelect('wt.milestones', 'milestones')
      .leftJoinAndSelect('milestones.tasks', 'tasks')
      .leftJoinAndSelect('tasks.assigned_to_user', 'assigned_to_user')
      .leftJoinAndSelect('tasks.assigned_multiple', 'assigned_multiple')
      .where('wt.is_template = false')
      .orderBy('wt.created_at', 'DESC');

    if (search) {
      const terms = String(search)
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      if (terms.length > 0) {
        qb.andWhere(
          new Brackets((subQb) => {
            terms.forEach((term, idx) => {
              const paramKey = `search_${idx}`;
              const condition = `(wt.ticket_id ILIKE :${paramKey} OR site.name ILIKE :${paramKey} OR site.code ILIKE :${paramKey} OR purchase_orders.po_number ILIKE :${paramKey})`;
              if (idx === 0) {
                subQb.where(condition, { [paramKey]: `%${term}%` });
              } else {
                subQb.orWhere(condition, { [paramKey]: `%${term}%` });
              }
            });
          }),
        );
      }
    }

    if (customer_id) {
      const customers = customer_id.split(',');
      qb.andWhere('purchase_orders.id IS NOT NULL')
        .andWhere('customer.name IN (SELECT name FROM customers WHERE id IN (:...customers))', { customers });
    }

    if (project_id) {
      const projects = project_id.split(',');
      qb.andWhere('purchase_orders.id IS NOT NULL')
        .andWhere('project.name IN (SELECT name FROM projects WHERE id IN (:...projects))', { projects });
    }

    if (job_category) {
      const categories = job_category.split(',');
      qb.andWhere('wt.job_category IN (:...categories)', { categories });
    }

    const data = await qb.getMany();

    const selectedTaskColumns = task_columns
      ? (Array.isArray(task_columns) ? task_columns : task_columns.split(','))
          .map((t: string) => t.trim())
          .filter(Boolean)
      : [];

    // 1. Gather all unique task names in milestone order
    const taskOrder: { [key: string]: number } = {};
    data.forEach((ticket) => {
      ticket.milestones?.forEach((ms) => {
        ms.tasks?.forEach((t) => {
          if (t.name && !(t.name in taskOrder)) {
            taskOrder[t.name] = (ms.order_index || 0) * 100 + (t.task_order_index || 0);
          }
        });
      });
    });
    const sortedTaskNames = Object.keys(taskOrder).sort((a, b) => taskOrder[a] - taskOrder[b]);

    // Use selected task columns if specified, otherwise include all tasks found
    const columnsToExport = selectedTaskColumns.length > 0 ? selectedTaskColumns : sortedTaskNames;

    // 2. Prepare Sheet 1: Workload Tickets Matrix
    const ticketRows = data.map((ticket, idx) => {
      const pos = ticket.purchase_orders || [];
      const customers = [...new Set(pos.map((p: any) => p.customer?.name).filter(Boolean))].join(', ') || '-';
      const projects = [...new Set(pos.map((p: any) => p.project?.name).filter(Boolean))].join(', ') || '-';
      const poNumbers = [...new Set(pos.map((p: any) => p.po_number).filter(Boolean))].join(', ') || '-';

      const uniqueIds = pos.map((po: any) => {
        const createdAtStr = po.createdAtParseDate || (po.created_at ? moment(po.created_at).format('YYYY-MM-DD HH:mm:ss') : moment().format('YYYY-MM-DD HH:mm:ss'));
        return exportUniqueId(po.id, createdAtStr);
      }).filter(Boolean).join(', ') || '-';

      // Flatten all tasks in this ticket
      const allTasks: WorkloadTask[] = [];
      ticket.milestones?.forEach((ms) => {
        if (ms.tasks) allTasks.push(...ms.tasks);
      });

      const totalTasks = allTasks.length;
      const completedTasks = allTasks.filter((t) => t.status === 'Completed').length;
      const progressPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

      const ticketCompletedDate = (ticket.status === 'Completed' || ticket.status === 'Confirmed Finished') && ((ticket as any).completed_at || ticket.updated_at)
        ? moment((ticket as any).completed_at || ticket.updated_at).format('YYYY-MM-DD HH:mm')
        : '-';

      const row: any = {
        'No': idx + 1,
        'Ticket ID': ticket.ticket_id || '-',
        'Customer': customers,
        'Project': projects,
        'Job Category': ticket.job_category || '-',
        'Site Code': ticket.site?.code || '-',
        'Site Name': ticket.site?.name || '-',
        'PO Numbers': poNumbers,
        'Biosron Unique IDs': uniqueIds,
        'Status Tiket': ticket.status || '-',
        'Completed Date': ticketCompletedDate,
        'Progress (%)': `${progressPct}%`,
        'Total Tasks': totalTasks,
        'Completed Tasks': completedTasks,
      };

      // Add dynamic task columns (matching visible columns or all)
      columnsToExport.forEach((taskName) => {
        const matchingTask = allTasks.find((t) => t.name === taskName);
        if (matchingTask) {
          const pic = matchingTask.assigned_to_user?.name || (matchingTask.assigned_multiple && matchingTask.assigned_multiple.length > 0 ? matchingTask.assigned_multiple.map((u: any) => u.name).join(', ') : '-');
          const isDone = matchingTask.status === 'Completed';
          const completedDateStr = isDone && ((matchingTask as any).completed_at || matchingTask.updated_at)
            ? ` (Done: ${moment((matchingTask as any).completed_at || matchingTask.updated_at).format('YYYY-MM-DD HH:mm')})`
            : '';
          row[taskName] = `[${matchingTask.status || 'Pending'}] ${pic}${completedDateStr}`;
        } else {
          row[taskName] = '-';
        }
      });

      row['Created By'] = ticket.created_by_user?.name || ticket.created_by_user?.nik || 'System';
      row['Created At'] = ticket.created_at ? moment(ticket.created_at).format('YYYY-MM-DD HH:mm') : '-';

      return row;
    });

    // 3. Prepare Sheet 2: Task Details Breakdown
    const taskRows: any[] = [];
    let taskIdx = 1;
    data.forEach((ticket) => {
      const pos = ticket.purchase_orders || [];
      const customers = [...new Set(pos.map((p: any) => p.customer?.name).filter(Boolean))].join(', ') || '-';
      const projects = [...new Set(pos.map((p: any) => p.project?.name).filter(Boolean))].join(', ') || '-';
      const poNumbers = [...new Set(pos.map((p: any) => p.po_number).filter(Boolean))].join(', ') || '-';

      ticket.milestones?.forEach((ms) => {
        ms.tasks?.forEach((task) => {
          if (selectedTaskColumns.length > 0 && !selectedTaskColumns.includes(task.name)) {
            return;
          }

          const pic = task.assigned_to_user?.name || '-';
          const multiplePics = (task.assigned_multiple || []).map((u: any) => u.name).filter(Boolean).join(', ') || '-';
          const completedDate = task.status === 'Completed' && ((task as any).completed_at || task.updated_at)
            ? moment((task as any).completed_at || task.updated_at).format('YYYY-MM-DD HH:mm')
            : '-';

          taskRows.push({
            'No': taskIdx++,
            'Ticket ID': ticket.ticket_id || '-',
            'Customer': customers,
            'Project': projects,
            'Job Category': ticket.job_category || '-',
            'Site Code': ticket.site?.code || '-',
            'Site Name': ticket.site?.name || '-',
            'PO Numbers': poNumbers,
            'Milestone': ms.name || '-',
            'Task Name': task.name || '-',
            'Task Status': task.status || '-',
            'Completed Date': completedDate,
            'PIC (Lead)': pic,
            'Team / Multiple Assignees': multiplePics,
            'Deadline': task.deadline ? moment(task.deadline).format('YYYY-MM-DD') : '-',
            'Notes / Watermark': task.watermark_notes || '-',
            'Last Updated': task.updated_at ? moment(task.updated_at).format('YYYY-MM-DD HH:mm') : '-',
          });
        });
      });
    });

    const wb = xlsx.utils.book_new();

    const wsTickets = xlsx.utils.json_to_sheet(ticketRows);
    xlsx.utils.book_append_sheet(wb, wsTickets, 'Workload Tickets');

    if (taskRows.length > 0) {
      const wsTasks = xlsx.utils.json_to_sheet(taskRows);
      xlsx.utils.book_append_sheet(wb, wsTasks, 'Task Breakdown');
    }

    const exportsDir = path.resolve('./exports');
    if (!fs.existsSync(exportsDir)) {
      fs.mkdirSync(exportsDir);
    }

    const fileName = `WorkloadTickets-${Date.now()}.xlsx`;
    const filePath = path.join(exportsDir, fileName);
    xlsx.writeFile(wb, filePath, { compression: true });

    return filePath;
  }

  async getUniqueTaskNames(): Promise<string[]> {
    const results = await this.taskRepo.createQueryBuilder('task')
      .select('DISTINCT(task.name)', 'name')
      .leftJoin('task.milestone', 'milestone')
      .leftJoin('milestone.workload_ticket', 'workload_ticket')
      .where('task.name IS NOT NULL')
      .andWhere('workload_ticket.is_template = false')
      .orderBy('task.name', 'ASC')
      .getRawMany();
    return results.map(r => r.name);
  }

  async findOne(id: number): Promise<WorkloadTicket> {
    const ticket = await this.ticketRepo.createQueryBuilder('wt')
      .leftJoinAndSelect('wt.site', 'site')
      .leftJoinAndSelect('wt.purchase_orders', 'purchase_orders')
      .leftJoinAndSelect('purchase_orders.customer', 'customer')
      .leftJoinAndSelect('wt.milestones', 'milestones')
      .leftJoinAndSelect('milestones.tasks', 'tasks')
      .leftJoinAndSelect('tasks.assigned_to_user', 'assigned_to_user')
      .leftJoinAndSelect('tasks.evidence_file', 'evidence_file')
      .leftJoinAndSelect('tasks.attachments', 'attachments')
      .leftJoinAndSelect('attachments.file', 'att_file')
      .leftJoinAndSelect('tasks.assigned_multiple', 'assigned_multiple')
      .where('wt.id = :id', { id })
      .getOne();
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Ticket not found');

    if (ticket.milestones) {
      ticket.milestones.sort((a, b) => a.order_index - b.order_index);
      for (const m of ticket.milestones) {
        if (m.tasks) m.tasks.sort((a, b) => a.task_order_index - b.task_order_index);
      }
    }
    if (ticket.purchase_orders) {
      ticket.purchase_orders = ticket.purchase_orders.map(po => {
        const createdAtStr = po.createdAtParseDate || moment(po.created_at).format('YYYY-MM-DD HH:mm:ss');
        return {
          ...po,
          unique_id: exportUniqueId(po.id, createdAtStr)
        } as any;
      });
    }
    return ticket;
  }

  async deleteWholeTicket(id: number): Promise<void> {
    const ticket = await this.ticketRepo.findOne(id, {
      relations: ['purchase_orders', 'milestones', 'milestones.tasks', 'milestones.tasks.attachments']
    });
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Ticket not found');

    // 1. Unlink POs
    if (ticket.purchase_orders && ticket.purchase_orders.length > 0) {
      for (const po of ticket.purchase_orders) {
        po.workload_ticket_id = null;
        await this.poRepo.save(po);
      }
    }

    // 2. Delete child data
    if (ticket.milestones) {
      for (const m of ticket.milestones) {
        if (m.tasks) {
          for (const t of m.tasks) {
            if (t.attachments) {
              await this.attachmentRepo.remove(t.attachments);
            }
            await this.taskRepo.remove(t);
          }
        }
        await this.milestoneRepo.remove(m);
      }
    }

    // 3. Delete ticket
    await this.ticketRepo.remove(ticket);
  }

  async addMilestone(ticketId: number, name: string): Promise<Milestone> {
    const ticket = await this.ticketRepo.findOne(ticketId, { relations: ['milestones'] });
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Ticket not found');

    const count = ticket.milestones ? ticket.milestones.length : 0;
    
    let isAllPreviousCompleted = true;
    if (ticket.milestones) {
      for (const m of ticket.milestones) {
        if (m.status !== 'Completed' && m.status !== 'Confirmed Finished') {
          isAllPreviousCompleted = false;
          break;
        }
      }
    }

    const milestone = this.milestoneRepo.create({
      workload_ticket_id: ticketId,
      name,
      order_index: count + 1,
      status: isAllPreviousCompleted ? 'Active' : 'Pending',
    });
    
    const savedMilestone = await this.milestoneRepo.save(milestone);

    if (ticket.status === 'Completed' || ticket.status === 'Confirmed Finished') {
      ticket.status = 'In Progress';
      await this.ticketRepo.save(ticket);
    }

    return savedMilestone;
  }

  async reorderMilestones(ticketId: number, orderIds: number[]): Promise<void> {
    for (let i = 0; i < orderIds.length; i++) {
      await this.milestoneRepo.update(orderIds[i], { order_index: i + 1 });
    }
  }

  async reorderTasks(milestoneId: number, orderIds: number[]): Promise<void> {
    for (let i = 0; i < orderIds.length; i++) {
      await this.taskRepo.update(orderIds[i], { task_order_index: i + 1 });
    }
  }

  async editMilestone(id: number, name: string): Promise<Milestone> {
    const milestone = await this.milestoneRepo.findOne(id);
    if (!milestone) throw failedResponse(HttpStatus.NOT_FOUND, 'Milestone not found');
    milestone.name = name;
    return await this.milestoneRepo.save(milestone);
  }

  async getMilestoneTasks(milestoneId: number): Promise<WorkloadTask[]> {
    return this.taskRepo.find({
      where: { milestone_id: milestoneId },
      order: { task_order_index: 'ASC' },
      relations: ['assigned_to_user', 'assigned_multiple']
    });
  }

  async confirmMilestoneFinished(id: number): Promise<Milestone> {
    const milestone = await this.milestoneRepo.findOne(id, { relations: ['workload_ticket'] });
    if (!milestone) throw failedResponse(HttpStatus.NOT_FOUND, 'Milestone not found');
    if (milestone.status !== 'Completed') {
        throw failedResponse(HttpStatus.BAD_REQUEST, 'Milestone must be Completed to be confirmed.');
    }
    
    milestone.status = 'Confirmed Finished';
    
    // Check if there are next milestones, if not mark the ticket as Completed if it wasn't already.
    // However, the next milestone logic is typically handled in handleNextTaskNotification.
    // If we mark it Confirmed Finished, the cron job stops reminding about it.
    
    return await this.milestoneRepo.save(milestone);
  }

  async confirmTicketFinished(id: number): Promise<WorkloadTicket> {
    const ticket = await this.ticketRepo.findOne(id);
    if (!ticket) throw failedResponse(HttpStatus.NOT_FOUND, 'Ticket not found');
    if (ticket.status !== 'Completed') {
        throw failedResponse(HttpStatus.BAD_REQUEST, 'Ticket must be Completed to be confirmed.');
    }
    
    ticket.status = 'Confirmed Finished';
    
    return await this.ticketRepo.save(ticket);
  }

  async deleteMilestone(id: number): Promise<void> {
    const m = await this.milestoneRepo.findOne(id, { relations: ['tasks'] });
    if (!m) return;
    
    if (m.tasks && m.tasks.length > 0) {
      const taskIds = m.tasks.map(t => t.id);
      await this.attachmentRepo.delete({ task_id: In(taskIds) });
      // Delete tasks
      await this.taskRepo.delete({ milestone_id: m.id });
    }
    
    await this.milestoneRepo.delete(id);
  }

  async addTask(milestoneId: number, payload: any): Promise<WorkloadTask> {
    const milestone = await this.milestoneRepo.findOne(milestoneId, { relations: ['tasks', 'workload_ticket', 'workload_ticket.site'] });
    if (!milestone) throw failedResponse(HttpStatus.NOT_FOUND, 'Milestone not found');

    const count = milestone.tasks ? milestone.tasks.length : 0;
    
    let isAllPreviousCompleted = true;
    if (milestone.tasks) {
      for (const t of milestone.tasks) {
        if (t.status !== 'Completed') {
          isAllPreviousCompleted = false;
          break;
        }
      }
    }

    const isFirstActiveTask = (count === 0 && milestone.status === 'Active') || (count > 0 && isAllPreviousCompleted && (milestone.status === 'Completed' || milestone.status === 'Active'));

    const assignedIds = Array.isArray(payload.assigned_to) ? payload.assigned_to : [payload.assigned_to];
    const primaryId = assignedIds[0] || null;

    const task = this.taskRepo.create({
      milestone_id: milestoneId,
      name: payload.name,
      assigned_to: primaryId,
      deadline: payload.deadline,
      status: isFirstActiveTask ? 'In Progress' : 'Pending',
      task_order_index: count + 1,
    });
    let savedTask = await this.taskRepo.save(task);

    if (milestone.status === 'Completed' || milestone.status === 'Confirmed Finished') {
      milestone.status = 'Active';
      await this.milestoneRepo.save(milestone);
    }

    if (milestone.workload_ticket && (milestone.workload_ticket.status === 'Completed' || milestone.workload_ticket.status === 'Confirmed Finished')) {
      milestone.workload_ticket.status = 'In Progress';
      await this.ticketRepo.save(milestone.workload_ticket);
    }

    let users = [];
    if (assignedIds.length > 0) {
      users = await getManager().getRepository(User).findByIds(assignedIds);
      savedTask.assigned_multiple = users;
      savedTask = await this.taskRepo.save(savedTask);
    }

    // Stamp in_progress_at if this task immediately becomes In Progress (first task in active milestone)
    if (isFirstActiveTask) {
      savedTask.in_progress_at = new Date();
      await this.taskRepo.save(savedTask);

      const siteText = milestone.workload_ticket?.site ? ` di Site ${milestone.workload_ticket.site.name} (${milestone.workload_ticket.site.code})` : '';
      const deadlineText = savedTask.deadline ? ` sebelum ${moment(savedTask.deadline).format('DD-MM-YYYY')}` : '';
      
      const allNames = users.map(u => u.name).join(', ');
      const linkText = milestone.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${milestone.workload_ticket.ticket_id}` : '';
      for (const user of users) {
        if (user.phone) {
          await this.sendWhatsappNotification(user.phone, `Hai ${allNames}! segera selesaikan Tugas anda: ${savedTask.name}${siteText}${deadlineText}.\nJika Pending Bukan di kamu *segera update di my task agar KPI mu tetap terjaga*${linkText}`);
        }
      }
    }

    return savedTask;
  }

  async addPredecessorTask(taskId: number, payload: any): Promise<WorkloadTask> {
    const currentTask = await this.taskRepo.findOne(taskId, { relations: ['milestone', 'milestone.workload_ticket', 'milestone.workload_ticket.site'] });
    if (!currentTask) throw failedResponse(HttpStatus.NOT_FOUND, 'Task not found');

    // Shift existing tasks in the same milestone down by 1
    await this.taskRepo.createQueryBuilder()
      .update(WorkloadTask)
      .set({ task_order_index: () => 'task_order_index + 1' })
      .where('milestone_id = :milestoneId AND task_order_index >= :orderIndex', {
        milestoneId: currentTask.milestone_id,
        orderIndex: currentTask.task_order_index,
      })
      .execute();

    // Create the new predecessor task in the opened spot
    const task = this.taskRepo.create({
      milestone_id: currentTask.milestone_id,
      name: payload.name,
      assigned_to: payload.assigned_to,
      deadline: payload.deadline,
      status: 'In Progress', // Predecessors are immediately active blocking the current task
      in_progress_at: new Date(),
      task_order_index: currentTask.task_order_index,
    });
    const savedTask = await this.taskRepo.save(task);

    // Revert current task back to Pending
    currentTask.status = 'Pending';
    currentTask.task_order_index = currentTask.task_order_index + 1;
    await this.taskRepo.save(currentTask);

    // Notify the newly assigned user
    const user = await getManager().getRepository(User).findOne(payload.assigned_to);
    if (user && user.phone) {
      const siteText = currentTask.milestone?.workload_ticket?.site ? ` di Site ${currentTask.milestone.workload_ticket.site.name} (${currentTask.milestone.workload_ticket.site.code})` : '';
      const deadlineText = savedTask.deadline ? ` sebelum ${moment(savedTask.deadline).format('DD-MM-YYYY')}` : '';
      const linkText = currentTask.milestone?.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${currentTask.milestone.workload_ticket.ticket_id}` : '';
      await this.sendWhatsappNotification(user.phone, `Hai ${user.name}! segera selesaikan Tugas anda: ${savedTask.name}${siteText}${deadlineText}.${linkText}`);
    }

    return savedTask;
  }

  async deleteTask(id: number): Promise<void> {
    const taskToDelete = await this.taskRepo.findOne(id);
    if (!taskToDelete) return;

    await this.taskRepo.delete(id);

    // Close the gap in sequence
    await this.taskRepo.createQueryBuilder()
      .update(WorkloadTask)
      .set({ task_order_index: () => 'task_order_index - 1' })
      .where('milestone_id = :milestoneId AND task_order_index > :orderIndex', {
        milestoneId: taskToDelete.milestone_id,
        orderIndex: taskToDelete.task_order_index,
      })
      .execute();

    // If the deleted task was currently active, the next task in line must take its place
    if (taskToDelete.status === 'In Progress') {
      // We pass a pseudo-task to leverage the existing progression logic.
      // It looks for currentTask.task_order_index + 1, so we pass index - 1.
      await this.handleNextTaskNotification({
        milestone_id: taskToDelete.milestone_id,
        task_order_index: taskToDelete.task_order_index - 1
      } as WorkloadTask);
    }
  }

  async updateTaskAssignee(taskId: number, userId: number): Promise<WorkloadTask> {
    const task = await this.taskRepo.findOne(taskId, { relations: ['assigned_to_user', 'milestone', 'milestone.workload_ticket', 'milestone.workload_ticket.site'] });
    if (!task) throw failedResponse(HttpStatus.NOT_FOUND, 'Task not found');

    if (task.assigned_to === userId) return task; // no change

    const now = new Date();
    task.pic_history = task.pic_history || [];

    // Calculate duration only if task was actually In Progress
    let durationHours = 0;
    if (task.in_progress_at) {
      const durationMs = now.getTime() - new Date(task.in_progress_at).getTime();
      durationHours = Math.round(durationMs / (1000 * 60 * 60));
    }

    const historyItem = {
      user_id: task.assigned_to,
      name: task.assigned_to_user?.name || 'Unassigned',
      assigned_at: task.in_progress_at || null, // Null if it was never in progress
      removed_at: now,
      duration_hours: durationHours
    };

    task.pic_history.push(historyItem);
    task.assigned_to = userId;

    const newUser = await getManager().getRepository(User).findOne(userId);
    task.assigned_to_user = newUser;
    
    // Clear old multiple PICs and set to the new single PIC so frontend doesn't render stale data
    if (newUser) {
      task.assigned_multiple = [newUser];
    } else {
      task.assigned_multiple = [];
    }

    // If reassigned while In Progress, reset the timer for the new PIC
    if (task.status === 'In Progress') {
      task.in_progress_at = now;
    }

    await this.taskRepo.save(task);

    if (task.status === 'In Progress' && newUser && newUser.phone) {
      const siteText = task.milestone?.workload_ticket?.site ? ` di Site ${task.milestone.workload_ticket.site.name} (${task.milestone.workload_ticket.site.code})` : '';
      const deadlineText = task.deadline ? ` sebelum ${moment(task.deadline).format('DD-MM-YYYY')}` : '';
      const linkText = task.milestone?.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${task.milestone.workload_ticket.ticket_id}` : '';
      await this.sendWhatsappNotification(newUser.phone, `Hai ${newUser.name}! segera selesaikan Tugas anda: ${task.name}${siteText}${deadlineText}.\nJika Pending Bukan di kamu *segera update di my task agar KPI mu tetap terjaga*${linkText}`);
    }

    return task;
  }

  async updateTaskStatus(taskId: number, payload: any, userId?: number): Promise<any> {
    const task = await this.taskRepo.findOne(taskId, { relations: ['milestone', 'milestone.workload_ticket', 'milestone.workload_ticket.site', 'assigned_to_user', 'assigned_multiple'] });
    if (!task) throw failedResponse(HttpStatus.NOT_FOUND, 'Task not found');

    if (payload.status === 'Completed' && !payload.evidence_file_id) {
      throw failedResponse(HttpStatus.BAD_REQUEST, 'Evidence file is required for Completed status');
    }
    if ((payload.status === 'Issue' || payload.status === 'No Need') && !payload.watermark_notes) {
      throw failedResponse(HttpStatus.BAD_REQUEST, 'Watermark notes required for Issue/No Need status');
    }

    const isRevertingToPending = payload.status === 'Pending' && task.status !== 'Pending';

    if (payload.status) task.status = payload.status;
    if (payload.evidence_file_id) task.evidence_file_id = payload.evidence_file_id;
    if (payload.watermark_notes) task.watermark_notes = payload.watermark_notes;

    if (userId && !payload.preserve_owner) {
      if (task.assigned_to !== userId) {
        task.assigned_to = userId;
        task.assigned_to_user = { id: userId } as any;
      }
      task.assigned_multiple = [];
    }

    await this.taskRepo.save(task);

    if (payload.status === 'Completed' || payload.status === 'No Need') {
      await this.handleNextTaskNotification(task);
    } else if (isRevertingToPending) {
      if (payload.pending_reason_task_id) {
        const existingTask = await this.taskRepo.findOne(payload.pending_reason_task_id, {
          relations: ['assigned_to_user', 'milestone', 'milestone.workload_ticket', 'milestone.workload_ticket.site']
        });

        if (existingTask) {
          const oldIndex = existingTask.task_order_index;
          const currentIndex = task.task_order_index;

          if (oldIndex < currentIndex - 1) {
            // Shift tasks between oldIndex (exclusive) and currentIndex (exclusive) DOWN by 1
            await this.taskRepo.createQueryBuilder()
              .update(WorkloadTask)
              .set({ task_order_index: () => 'task_order_index - 1' })
              .where('milestone_id = :milestoneId AND task_order_index > :oldIndex AND task_order_index < :currentIndex', {
                milestoneId: task.milestone_id,
                oldIndex,
                currentIndex
              })
              .execute();

            existingTask.task_order_index = currentIndex - 1;
          } else if (oldIndex > currentIndex) {
            // Shift tasks between currentIndex (inclusive) and oldIndex (exclusive) UP by 1
            await this.taskRepo.createQueryBuilder()
              .update(WorkloadTask)
              .set({ task_order_index: () => 'task_order_index + 1' })
              .where('milestone_id = :milestoneId AND task_order_index >= :currentIndex AND task_order_index < :oldIndex', {
                milestoneId: task.milestone_id,
                currentIndex,
                oldIndex
              })
              .execute();

            existingTask.task_order_index = currentIndex;
            // The current task was shifted to currentIndex + 1
            task.task_order_index = currentIndex + 1;
            await this.taskRepo.save(task);
          }

          existingTask.status = 'In Progress';
          existingTask.in_progress_at = new Date();
          await this.taskRepo.save(existingTask);

          if (existingTask.assigned_to_user && existingTask.assigned_to_user.phone) {
            const site = task.milestone?.workload_ticket?.site;
            const sitePrefix = site ? `${site.code}-${site.name}` : '-';
            const rejecterName = task.assigned_to_user?.name || 'Unknown';
            const linkText = task.milestone?.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${task.milestone.workload_ticket.ticket_id}` : '';
            const message = `Tugas Anda (${existingTask.name}) pada (${sitePrefix}) telah di reject oleh ${rejecterName} (Menunggu Task Anda selesai). Harap segera ditindaklanjuti dan hubungi ${rejecterName} untuk detail rejection!!${linkText}`;
            await this.sendWhatsappNotification(existingTask.assigned_to_user.phone, message);
          }
        }
      } else {
        throw failedResponse(HttpStatus.BAD_REQUEST, 'A pending_reason_task_id is required when changing status to Pending');
      }
    }

    if (payload.override_date) {
      await this.taskRepo.query(`UPDATE workload_tasks SET updated_at = $1 WHERE id = $2`, [new Date(payload.override_date), task.id]);
    }

    return { success: true };
  }

  async addTaskAttachment(taskId: number, fileId: number): Promise<WorkloadTaskAttachment> {
    const task = await this.taskRepo.findOne(taskId);
    if (!task) throw failedResponse(HttpStatus.NOT_FOUND, 'Task not found');
    const file = await this.fileRepo.findOne(fileId);
    if (!file) throw failedResponse(HttpStatus.NOT_FOUND, 'File not found');

    const attachment = this.attachmentRepo.create({ task_id: taskId, file_id: fileId });
    return this.attachmentRepo.save(attachment);
  }

  async removeTaskAttachment(taskId: number, attachmentId: number): Promise<void> {
    const attachment = await this.attachmentRepo.findOne(attachmentId);
    if (!attachment || attachment.task_id !== taskId)
      throw failedResponse(HttpStatus.NOT_FOUND, 'Attachment not found');
    await this.attachmentRepo.remove(attachment);
  }

  async removeTaskEvidence(taskId: number): Promise<void> {
    const task = await this.taskRepo.findOne(taskId);
    if (!task) throw failedResponse(HttpStatus.NOT_FOUND, 'Task not found');
    
    task.evidence_file_id = null as any;
    await this.taskRepo.save(task);
  }

  private async handleNextTaskNotification(currentTask: WorkloadTask) {
    const currentMilestone = await this.milestoneRepo.findOne(currentTask.milestone_id, { relations: ['workload_ticket', 'workload_ticket.site', 'workload_ticket.created_by_user'] });
    const siteText = currentMilestone.workload_ticket?.site ? ` di Site ${currentMilestone.workload_ticket.site.name} (${currentMilestone.workload_ticket.site.code})` : '';

    const allTasks = await this.taskRepo.find({
      where: { milestone_id: currentTask.milestone_id },
      relations: ['assigned_to_user', 'assigned_multiple']
    });

    const pendingTasks = allTasks.filter(t => t.status === 'Pending').sort((a, b) => a.task_order_index - b.task_order_index);
    const inProgressTasks = allTasks.filter(t => t.status === 'In Progress');
    const hasUnfinishedTasks = allTasks.some(t => t.status !== 'Completed' && t.status !== 'No Need');

    if (hasUnfinishedTasks) {
      if (inProgressTasks.length === 0 && pendingTasks.length > 0) {
        const nextTask = pendingTasks[0];
        nextTask.status = 'In Progress';
        nextTask.in_progress_at = new Date();
        await this.taskRepo.save(nextTask);

        const usersToNotify = [];
        if (nextTask.assigned_to_user) usersToNotify.push(nextTask.assigned_to_user);
        if (nextTask.assigned_multiple) {
          nextTask.assigned_multiple.forEach(u => {
            if (!usersToNotify.find(existing => existing.id === u.id)) usersToNotify.push(u);
          });
        }

        const allNames = usersToNotify.map(u => u.name).join(', ');
        const linkText = currentMilestone.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${currentMilestone.workload_ticket.ticket_id}` : '';
        for (const u of usersToNotify) {
          if (u.phone) {
            const deadlineText = nextTask.deadline ? ` sebelum ${moment(nextTask.deadline).format('DD-MM-YYYY')}` : '';
            await this.sendWhatsappNotification(u.phone, `Hai ${allNames}! segera selesaikan Tugas anda: ${nextTask.name}${siteText}${deadlineText}.\nJika Pending Bukan di kamu *segera update di my task agar KPI mu tetap terjaga*${linkText}`);
          }
        }
      }
      return;
    }

    currentMilestone.status = 'Completed';
    await this.milestoneRepo.save(currentMilestone);

      // Notify the creator that this milestone is completed
      const creator = currentMilestone.workload_ticket?.created_by_user;
      if (creator && creator.phone) {
        const ticketName = currentMilestone.workload_ticket?.ticket_id || 'Unknown';
        const milestoneName = currentMilestone.name || 'Unknown';
        const linkText = currentMilestone.workload_ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/workload-tickets/${currentMilestone.workload_ticket_id}` : '';
        const msg = `Hai ${creator.name} Milestone *${milestoneName}* di workload ticket kamu *${ticketName}* sudah selesai dikerjakan. Aku akan teruskan ini ke team ESAR. pastikan beneran udah bisa ditagih ya, kalau tidak harap tambahkan task baru di milestone nya, Jika memang sudah selesai masuk ke Workload tikect detail dan tekan *CONFIRM FINISH* pada milestone *${milestoneName}*${linkText}`;
        await this.sendWhatsappNotification(creator.phone, msg);
      }

      const nextMilestone = await this.milestoneRepo.findOne({
        where: {
          workload_ticket_id: currentMilestone.workload_ticket_id,
          order_index: currentMilestone.order_index + 1
        }
      });

      if (nextMilestone) {
        nextMilestone.status = 'Active';
        await this.milestoneRepo.save(nextMilestone);

        const firstTask = await this.taskRepo.findOne({
          where: { milestone_id: nextMilestone.id, task_order_index: 1 },
          relations: ['assigned_to_user', 'assigned_multiple']
        });
        if (firstTask) {
          if (firstTask.status === 'Pending') {
            firstTask.status = 'In Progress';
            await this.taskRepo.save(firstTask);

            const usersToNotify2 = [];
            if (firstTask.assigned_to_user) usersToNotify2.push(firstTask.assigned_to_user);
            if (firstTask.assigned_multiple) {
              firstTask.assigned_multiple.forEach(u => {
                if (!usersToNotify2.find(existing => existing.id === u.id)) usersToNotify2.push(u);
              });
            }

            const allNames2 = usersToNotify2.map(u => u.name).join(', ');
            const linkText = nextMilestone.workload_ticket?.ticket_id ? `\n\n🔗 Link: https://smarteye.ptbiosron.com/my-tasks?search=${nextMilestone.workload_ticket.ticket_id}` : '';
            for (const u of usersToNotify2) {
              if (u.phone) {
                const deadlineText = firstTask.deadline ? ` sebelum ${moment(firstTask.deadline).format('DD-MM-YYYY')}` : '';
                await this.sendWhatsappNotification(u.phone, `Hai ${allNames2}! Milestone baru dimulai. segera selesaikan Tugas anda: ${firstTask.name}${siteText}${deadlineText}.\nJika Pending Bukan di kamu *segera update di my task agar KPI mu tetap terjaga*${linkText}`);
              }
            }
          }
        }
      } else {
        await getManager().update(WorkloadTicket, currentMilestone.workload_ticket_id, { status: 'Completed' });
      }
  }

  async getEmployeeKpi(from: Date, to: Date, mode: string = 'started'): Promise<any[]> {
    // Get all tasks whose in_progress_at falls in the range (and updated_at for achievement mode)
    let queryBuilder = this.taskRepo.createQueryBuilder('task')
      .leftJoinAndSelect('task.assigned_to_user', 'user')
      .leftJoinAndSelect('user.employeePosition', 'position')
      .leftJoinAndSelect('task.assigned_multiple', 'multi_user')
      .leftJoinAndSelect('multi_user.employeePosition', 'multi_position')
      .leftJoinAndSelect('task.milestone', 'milestone')
      .leftJoinAndSelect('milestone.workload_ticket', 'ticket')
      .leftJoinAndSelect('ticket.site', 'site');
      
    if (mode === 'achievement') {
      queryBuilder = queryBuilder.where(
        `((COALESCE(task.in_progress_at, task.created_at) >= :from AND COALESCE(task.in_progress_at, task.created_at) <= :to)
        OR (task.updated_at >= :from AND task.updated_at <= :to))`,
        { from, to }
      );
    } else {
      queryBuilder = queryBuilder.where(
        `COALESCE(task.in_progress_at, task.created_at) >= :from AND COALESCE(task.in_progress_at, task.created_at) <= :to`,
        { from, to }
      );
    }

    const tasks = await queryBuilder.andWhere('ticket.is_template = false').getMany();

    // Group by user
    const userMap: Record<number, any> = {};
    const now = new Date();

    // Pre-populate with all internal & on board users, even those with 0 tasks
    const targetUsers = await getManager().getRepository(User)
      .createQueryBuilder('user')
      .leftJoinAndSelect('user.employeePosition', 'position')
      .where('LOWER(user.level_iresource) = :level', { level: 'internal' })
      .andWhere('LOWER(user.status_description) = :status', { status: 'on board' })
      .getMany();

    for (const user of targetUsers) {
      userMap[user.id] = {
        user_id: user.id,
        name: user.name,
        position: user.employeePosition?.name || '-',
        total_assigned: 0,
        completed: 0,
        in_progress: 0,
        pending: 0,
        issue: 0,
        review_customer: 0,
        no_need: 0,
        overdue: 0,
        on_time: 0,
        rejection_count: 0,
        total_aging_hours: 0,
        aging_count: 0,
        tasks: [], // Store simplified task list for frontend modal
      };
    }

    for (const task of tasks) {
      const usersMapForTask = new Map<number, any>();
      if (task.assigned_to_user) {
        usersMapForTask.set(task.assigned_to_user.id, task.assigned_to_user);
      }
      if (task.assigned_multiple && Array.isArray(task.assigned_multiple)) {
        for (const mu of task.assigned_multiple) {
          usersMapForTask.set(mu.id, mu);
        }
      }

      const users = Array.from(usersMapForTask.values());
      if (users.length === 0) continue;

      for (const user of users) {
        if (!userMap[user.id]) {
          continue; // Skip users that do not match the criteria (e.g. external or not on board)
        }

        const entry = userMap[user.id];

        const taskStart = new Date(task.in_progress_at || task.created_at);
        const taskUpdated = new Date(task.updated_at);
        const startedInRange = taskStart >= from && taskStart <= to;
        const updatedInRange = taskUpdated >= from && taskUpdated <= to;
        const completedInRange = task.status === 'Completed' && updatedInRange;

        let isOverdue = false;

        if (mode === 'achievement') {
          if (startedInRange) {
            entry.total_assigned++;
          }
          if (updatedInRange) {
            if (task.status === 'Completed') {
              entry.completed++;
              if (task.deadline && task.updated_at <= task.deadline) entry.on_time++;
            }
            else if (task.status === 'In Progress') entry.in_progress++;
            else if (task.status === 'Pending') entry.pending++;
            else if (task.status === 'Issue') entry.issue++;
            else if (task.status === 'Review Customer') entry.review_customer++;
            else if (task.status === 'No Need') entry.no_need++;

            if (['In Progress', 'Pending', 'Issue', 'Review Customer'].includes(task.status) && task.deadline && task.deadline < now) {
              entry.overdue++;
              isOverdue = true;
            }
          }
        } else {
          entry.total_assigned++;
          if (['In Progress', 'Pending', 'Issue'].includes(task.status) && task.deadline && task.deadline < now) {
            entry.overdue++;
            isOverdue = true;
          }

          if (task.status === 'Completed') {
            entry.completed++;
            // On-time: completed before or on deadline
            if (task.deadline && task.updated_at <= task.deadline) entry.on_time++;
          } else if (task.status === 'In Progress') {
            entry.in_progress++;
          } else if (task.status === 'Pending') {
            entry.pending++;
          } else if (task.status === 'Issue') {
            entry.issue++;
          } else if (task.status === 'Review Customer') {
            entry.review_customer++;
          } else if (task.status === 'No Need') {
            entry.no_need++;
          }
        }

        // Add task detail for drill-down
        entry.tasks.push({
          id: task.id,
          name: task.name,
          status: task.status,
          deadline: task.deadline,
          is_overdue: isOverdue,
          site_code: task.milestone?.workload_ticket?.site?.code || '-',
          site_name: task.milestone?.workload_ticket?.site?.name || 'Unknown Site',
          ticket_id: task.milestone?.workload_ticket?.id,
          in_progress_at: task.in_progress_at || task.created_at,
          updated_at: task.updated_at,
          started_in_range: startedInRange,
          completed_in_range: completedInRange,
          updated_in_range: updatedInRange
        });

        // Aging: hours between in_progress_at and completion (or now if still active)
        const startTime = task.in_progress_at || task.created_at;
        if (startTime) {
          const endTime = task.status === 'Completed' ? task.updated_at : now;
          const hours = (endTime.getTime() - startTime.getTime()) / (1000 * 60 * 60);
          entry.total_aging_hours += hours;
          entry.aging_count++;
        }

        // Rejection count: count pic_history entries where this user appears as a previous holder
        if (task.pic_history && Array.isArray(task.pic_history)) {
          for (const h of task.pic_history) {
            if (h.user_id === user.id) entry.rejection_count++;
          }
        }
      }
    }

    // Calculate derived metrics
    return Object.values(userMap).map((e: any) => ({
      ...e,
      completion_rate: e.total_assigned > 0 ? Math.round((e.completed / e.total_assigned) * 100 * 10) / 10 : 0,
      on_time_rate: e.completed > 0 ? Math.round((e.on_time / e.completed) * 100 * 10) / 10 : 0,
      avg_aging_hours: e.aging_count > 0 ? Math.round((e.total_aging_hours / e.aging_count) * 10) / 10 : 0,
    })).sort((a, b) => b.completion_rate - a.completion_rate);
  }

  async copyMilestones(targetTicketId: number, sourceTicketId: number): Promise<void> {
    const targetTicket = await this.ticketRepo.findOne(targetTicketId);
    if (!targetTicket) throw failedResponse(HttpStatus.NOT_FOUND, 'Target ticket not found');

    const sourceTicket = await this.ticketRepo.findOne(sourceTicketId, {
      relations: ['milestones', 'milestones.tasks', 'milestones.tasks.assigned_multiple'],
    });
    if (!sourceTicket) throw failedResponse(HttpStatus.NOT_FOUND, 'Source ticket not found');
    if (!sourceTicket.milestones || sourceTicket.milestones.length === 0) {
      throw failedResponse(HttpStatus.BAD_REQUEST, 'Source ticket has no milestones to copy');
    }

    // Sort source milestones by their original creation/id to preserve order conceptually
    sourceTicket.milestones.sort((a, b) => a.id - b.id);

    let nextMilestoneOrderIndex = await this.milestoneRepo.count({ where: { workload_ticket_id: targetTicketId } });

    const newDeadline = moment().add(7, 'days').toDate();

    for (const sMilestone of sourceTicket.milestones) {
      // Create clone milestone
      const newMilestone = this.milestoneRepo.create({
        workload_ticket_id: targetTicketId,
        name: sMilestone.name,
        status: 'Active',
        order_index: ++nextMilestoneOrderIndex,
      });
      const savedMilestone = await this.milestoneRepo.save(newMilestone);

      if (sMilestone.tasks && sMilestone.tasks.length > 0) {
        // Sort tasks by task_order_index to preserve order
        sMilestone.tasks.sort((a, b) => (a.task_order_index || 0) - (b.task_order_index || 0));

        let taskIndex = 1;
        for (const sTask of sMilestone.tasks) {
          const newTask = this.taskRepo.create({
            milestone_id: savedMilestone.id,
            name: sTask.name,
            assigned_to: sTask.assigned_to,
            status: 'In Progress', // Force all to In Progress, dropping previous_task_id
            task_order_index: taskIndex++,
            deadline: newDeadline,
            in_progress_at: new Date()
          });

          let savedTask = await this.taskRepo.save(newTask);

          if (sTask.assigned_multiple && sTask.assigned_multiple.length > 0) {
            savedTask.assigned_multiple = sTask.assigned_multiple;
            await this.taskRepo.save(savedTask);
          }
        }
      }
    }

    // Rollback target ticket to In Progress if it was completed
    if (targetTicket.status === 'Completed' || targetTicket.status === 'Confirmed Finished') {
      targetTicket.status = 'In Progress';
      await this.ticketRepo.save(targetTicket);
    }
  }

  async getDailyProgressReport(date: Date): Promise<any> {
    // We want the start of the day and end of the day
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    // 1. Fetch Absences for these users on the given date (Fetch ALL for today first)
    const absences = await this.absenceRepo.createQueryBuilder('absence')
      .where('absence.clock_in >= :start AND absence.clock_in <= :end', { start: startOfDay, end: endOfDay })
      .getMany();

    const userIdsWithAbsence = absences.map(a => a.user_id);

    // 2. Fetch Target Users (Internal + External with absence)
    const query = getManager().getRepository(User).createQueryBuilder('user')
      .leftJoinAndSelect('user.employeePosition', 'position')
      .where('(LOWER(user.status_description) = :onboard1 OR LOWER(user.status_description) = :onboard2)', { onboard1: 'on board', onboard2: 'on bord' });

    if (userIdsWithAbsence.length > 0) {
      query.andWhere(new Brackets(qb => {
        qb.where('LOWER(user.level_iresource) = :internal', { internal: 'internal' })
          .orWhere('(LOWER(user.level_iresource) = :external AND user.id IN (:...userIdsWithAbsence))', { external: 'external', userIdsWithAbsence });
      }));
    } else {
      query.andWhere('LOWER(user.level_iresource) = :internal', { internal: 'internal' });
    }

    const users = await query.getMany();

    if (!users || users.length === 0) {
      return { total_users: 0, total_present: 0, external_present: 0, on_time: 0, late: 0, total_tasks_completed: 0, users: [] };
    }

    const userIds = users.map(u => u.id);

    const absenceMap = new Map<number, any>();
    absences.forEach(a => absenceMap.set(a.user_id, a));

    // 3. Fetch Workload Tasks that were active/completed on this date for these users
    // A task is relevant if it was completed today, or if it is currently assigned to the user and is In Progress/Pending/Issue/No Need
    const tasks = await this.taskRepo.createQueryBuilder('task')
      .leftJoinAndSelect('task.assigned_to_user', 'user')
      .leftJoinAndSelect('task.assigned_multiple', 'multi_user')
      .leftJoinAndSelect('task.milestone', 'milestone')
      .leftJoinAndSelect('milestone.workload_ticket', 'ticket')
      .leftJoinAndSelect('ticket.site', 'site')
      .where(
        `((task.status = 'Completed' AND task.updated_at >= :start AND task.updated_at <= :end) OR
          (task.status IN ('In Progress', 'Pending', 'Issue', 'No Need')))`,
        { start: startOfDay, end: endOfDay }
      )
      .andWhere('ticket.is_template = false')
      .getMany();

    // Map Tasks to Users
    const userTasksMap = new Map<number, any[]>();
    for (const task of tasks) {
      const assignedUsers = new Set<number>();
      if (task.assigned_to_user) assignedUsers.add(task.assigned_to_user.id);
      if (task.assigned_multiple) {
        task.assigned_multiple.forEach((mu: any) => assignedUsers.add(mu.id));
      }

      assignedUsers.forEach(uid => {
        if (!userTasksMap.has(uid)) userTasksMap.set(uid, []);
        userTasksMap.get(uid).push(task);
      });
    }

    // 3.5 Fetch Live Distance Tracking for these users on the given date
    const dateString = moment(date).format('YYYY-MM-DD');
    const trackings = await this.distanceTrackingRepo.createQueryBuilder('dt')
      .where('dt.user_id IN (:...userIds)', { userIds })
      .andWhere('dt.date = :dateString', { dateString })
      .orderBy('dt.end_trip_time', 'DESC')
      .getMany();

    // Map the most recent tracking to each user
    const trackingMap = new Map<number, DistanceTracking>();
    trackings.forEach(t => {
      // Because it's ordered by DESC, the first one we see is the latest for that user if we haven't set it yet
      if (!trackingMap.has(t.userId)) {
        trackingMap.set(t.userId, t);
      }
    });

    // 4. Merge and format data
    let totalUsers = 0;
    let totalPresent = 0;
    let externalPresent = 0;
    let onTime = 0;
    let late = 0;
    let totalTasksCompleted = 0;

    const formattedUsers = users.map(user => {
      const isInternal = user.level_iresource?.toLowerCase() === 'internal';
      if (isInternal) {
        totalUsers++;
      }

      const absence = absenceMap.get(user.id);
      const userTasks = userTasksMap.get(user.id) || [];
      const tracking = trackingMap.get(user.id);

      let isPresent = false;
      let isLate = false;
      let clockInTime = null;
      let clockOutTime = null;

      if (absence) {
        isPresent = true;
        if (isInternal) {
          totalPresent++;
        } else {
          externalPresent++;
        }
        clockInTime = absence.clock_in;
        clockOutTime = absence.clock_out;
        if (absence.late_reason) {
          isLate = true;
          late++;
        } else {
          onTime++;
        }
      }

      let completedTasksCount = 0;
      let unfinishedTasksCount = 0;

      userTasks.forEach(t => {
        if (t.status === 'Completed' && new Date(t.updated_at) >= startOfDay && new Date(t.updated_at) <= endOfDay) {
          completedTasksCount++;
          totalTasksCompleted++;
        } else if (['In Progress', 'Pending', 'Issue'].includes(t.status)) {
          unfinishedTasksCount++;
        }
      });

      // We intentionally return all targeted users (including absent ones) so the frontend can display 'Not Yet Present' statistics.

      let finalLiveLat = tracking?.endLat || null;
      let finalLiveLng = tracking?.endLng || null;
      let finalLiveTime = tracking?.endTripTime || null;

      if (user.live_updated_at && user.live_lat && user.live_lng) {
        const liveUserTime = new Date(user.live_updated_at).getTime();
        const trackingTime = finalLiveTime ? Number(finalLiveTime) : 0;
        
        if (!finalLiveTime || liveUserTime > trackingTime) {
          finalLiveLat = user.live_lat;
          finalLiveLng = user.live_lng;
          finalLiveTime = liveUserTime;
        }
      }

      const displayName = isInternal ? user.name : `${user.name} (External)`;

      return {
        id: user.id,
        name: displayName,
        position: user.employeePosition?.name || '-',
        is_present: isPresent,
        is_late: isLate,
        clock_in: clockInTime,
        clock_out: clockOutTime,
        late_reason: absence?.late_reason || null,
        source: absence?.source || 'app',
        clock_in_source: absence?.clock_in_source || 'app',
        clock_out_source: absence?.clock_out_source || 'app',
        clock_in_latitude: absence?.clock_in_latitude || null,
        clock_in_longitude: absence?.clock_in_longitude || null,
        clock_out_latitude: absence?.clock_out_latitude || null,
        clock_out_longitude: absence?.clock_out_longitude || null,
        live_lat: finalLiveLat,
        live_lng: finalLiveLng,
        live_time: finalLiveTime,
        activity_plan: absence?.activity_plan || null,
        activity_result: absence?.activity_result || null,
        completed_tasks_count: completedTasksCount,
        unfinished_tasks_count: unfinishedTasksCount,
        is_internal: isInternal,
        tasks: userTasks.map(t => ({
          id: t.id,
          name: t.name,
          status: t.status,
          site_code: t.milestone?.workload_ticket?.site?.code || '-',
          ticket_id: t.milestone?.workload_ticket?.ticket_id || '-',
          updated_at: t.updated_at
        }))
      };
    }).filter(u => u !== null);

    return {
      total_users: totalUsers,
      total_present: totalPresent,
      external_present: externalPresent,
      on_time: onTime,
      late: late,
      total_tasks_completed: totalTasksCompleted,
      users: formattedUsers
    };
  }

  async getActiveFilters(query: any = {}): Promise<any> {
    const startDate = query.startDate;
    const endDate = query.endDate;
    
    console.log('DEBUG ACTIVE FILTERS CALLED', { startDate, endDate });

    const qb = this.poRepo.createQueryBuilder('po')
      .distinct(true)
      .select('customer.id', 'customer_id')
      .addSelect('customer.name', 'customer_name')
      .addSelect('project.id', 'project_id')
      .addSelect('project.name', 'project_name')
      .leftJoin('po.customer', 'customer')
      .leftJoin('po.project', 'project')
      .innerJoin('po.workload_ticket', 'workload_ticket')
      .leftJoin('workload_ticket.milestones', 'milestone')
      .leftJoin('milestone.tasks', 'task')
      .where('workload_ticket.is_template = false')
      .andWhere('workload_ticket.deleted_at IS NULL');

    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      qb.andWhere('(workload_ticket.created_at BETWEEN :start AND :end OR task.updated_at BETWEEN :start AND :end OR task.created_at BETWEEN :start AND :end)', { start, end });
    } else if (startDate) {
      qb.andWhere('(workload_ticket.created_at >= :startDate OR task.updated_at >= :startDate OR task.created_at >= :startDate)', { startDate: new Date(startDate) });
    } else if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      qb.andWhere('(workload_ticket.created_at <= :endDate OR task.updated_at <= :endDate OR task.created_at <= :endDate)', { endDate: end });
    }

    const raw = await qb.getRawMany();

    const uniqueCustomers = new Map();
    const uniqueProjects = new Map();

    raw.forEach(r => {
      if (r.customer_id) {
        const cName = (r.customer_name || '').trim();
        if (!uniqueCustomers.has(cName)) {
          uniqueCustomers.set(cName, { id: r.customer_id, name: cName });
        }
      }
      if (r.project_id) {
        const pName = (r.project_name || '').trim();
        if (!uniqueProjects.has(pName)) {
          uniqueProjects.set(pName, { id: r.project_id, name: pName });
        }
      }
    });

    const res = {
      customers: Array.from(uniqueCustomers.values()).sort((a, b) => (a.name || '').localeCompare(b.name || '')),
      projects: Array.from(uniqueProjects.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    };
      console.log('DEBUG ACTIVE FILTERS RETURN:', { customers: res.customers.length, projects: res.projects.length });
    return res;
  }

  async getTrendingTasks(query: any = {}): Promise<any> {
    const period = query.period || 'monthly';
    const taskNames = query.taskNames; // Expecting array or comma-separated string if from GET query

    let truncString = 'month';
    if (period === 'daily') truncString = 'day';
    if (period === 'weekly') truncString = 'week';
    if (period === 'yearly') truncString = 'year';

    const qb = this.taskRepo.createQueryBuilder('task')
      .select(`TO_CHAR(DATE_TRUNC('${truncString}', task.updated_at), 'YYYY-MM-DD')`, 'date')
      .addSelect('COUNT(DISTINCT task.id)', 'count')
      .addSelect('task.name', 'taskName')
      .addSelect('COALESCE(SUM(purchase_orders.unit_price), 0)', 'totalUnitPrice')
      .addSelect(`
        JSON_AGG(
          JSON_BUILD_OBJECT(
            'status', COALESCE(UPPER(purchase_orders.status), 'UNKNOWN'),
            'amount', purchase_orders.unit_price
          )
        )
      `, 'revenueDetailsRaw')
      .addSelect('ARRAY_AGG(DISTINCT project.name)', 'projectNames')
      .innerJoin('task.milestone', 'milestone')
      .innerJoin('milestone.workload_ticket', 'workload_ticket')
      .leftJoin('workload_ticket.purchase_orders', 'purchase_orders')
      .leftJoin('purchase_orders.customer', 'customer')
      .leftJoin('purchase_orders.project', 'project')
      .where('task.status = :status', { status: 'Completed' })
      .andWhere('workload_ticket.is_template = false')
      .andWhere('task.updated_at IS NOT NULL');

    const startDate = query.startDate;
    const endDate = query.endDate;
    const customerId = query.customer_id;
    const projectId = query.project_id;
    const jobCategory = query.job_category;

    if (customerId) {
      const customers = customerId.split(',');
      qb.andWhere('customer.name IN (SELECT name FROM customers WHERE id IN (:...customers))', { customers });
    }

    if (projectId) {
      const projects = projectId.split(',');
      qb.andWhere('project.name IN (SELECT name FROM projects WHERE id IN (:...projects))', { projects });
    }
    
    if (jobCategory) {
      const categories = jobCategory.split(',');
      qb.andWhere('workload_ticket.job_category IN (:...categories)', { categories });
    }

    if (taskNames) {
      const namesArray = Array.isArray(taskNames) ? taskNames : taskNames.split(',');
      if (namesArray.length > 0) {
        qb.andWhere('task.name IN (:...namesArray)', { namesArray });
      }
    }

    if (startDate) {
      qb.andWhere('task.updated_at >= :startDate', { startDate: new Date(startDate) });
    }
    
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      qb.andWhere('task.updated_at <= :endDate', { endDate: end });
    }

    qb.groupBy(`DATE_TRUNC('${truncString}', task.updated_at)`)
      .addGroupBy('task.name')
      .orderBy(`DATE_TRUNC('${truncString}', task.updated_at)`, 'ASC');

    const result = await qb.getRawMany();

    return result.map(r => {
      let parsedNames = [];
      if (Array.isArray(r.projectNames)) {
         parsedNames = r.projectNames;
      } else if (typeof r.projectNames === 'string') {
         parsedNames = r.projectNames.replace(/^\{|\}$/g, '').split(',').map(s => s.replace(/^"|"$/g, '').trim());
      }
      return {
        date: r.date,
        count: Number(r.count),
        taskName: r.taskName,
        totalUnitPrice: Number(r.totalUnitPrice || 0),
        revenueDetailsRaw: r.revenueDetailsRaw || [],
        projectNames: parsedNames.filter(n => n && n !== 'NULL' && n !== 'null')
      };
    });
  }

  async getTrendingExpenses(query: any = {}): Promise<any> {
    const period = query.period || 'monthly';
    let truncString = 'month';
    if (period === 'daily') truncString = 'day';
    if (period === 'weekly') truncString = 'week';
    if (period === 'yearly') truncString = 'year';

    const startDate = query.startDate;
    const endDate = query.endDate;
    const customerId = query.customer_id;
    const projectId = query.project_id;
    const jobCategory = query.job_category;
    const expenseMode = query.expenseMode || 'allFiltered';

    let dateWhere = '';
    const params: any[] = [];
    let startDateIdx = -1;
    let endDateIdx = -1;
    
    if (startDate) {
       params.push(new Date(startDate));
       startDateIdx = params.length;
       dateWhere += ` AND paid_date >= $${startDateIdx}`;
    }
    if (endDate) {
       const end = new Date(endDate);
       end.setHours(23, 59, 59, 999);
       params.push(end);
       endDateIdx = params.length;
       dateWhere += ` AND paid_date <= $${endDateIdx}`;
    }

    let customerWhere = '';
    let customerParamsStr = '';
    if (customerId && expenseMode !== 'allUnfiltered') {
       const cIds = customerId.split(',');
       const cParams = cIds.map(c => {
         params.push(c);
         return `$${params.length}`;
       }).join(',');
       customerWhere += ` AND customer_id IN (${cParams})`;
       customerParamsStr = cParams;
    }

    let projectWhereSpk = '';
    let excludeSpko = false;
    let excludeSpk = false;
    
    if (expenseMode === 'indirectOnly') {
       excludeSpk = true;
    } else if (expenseMode === 'projectOnly') {
       excludeSpko = true;
    }
    
    if (!excludeSpk && expenseMode !== 'allUnfiltered' && (projectId || jobCategory || query.taskNames)) {
       let poSubqueryWhere = `task.status = 'Completed' AND wt.is_template = false AND task.updated_at IS NOT NULL`;
       
       if (customerParamsStr) poSubqueryWhere += ` AND cust.name IN (SELECT name FROM customers WHERE id IN (${customerParamsStr}))`;
       
       if (projectId) {
          const pIds = projectId.split(',');
          const pParams = pIds.map(p => {
             params.push(p);
             return `$${params.length}`;
          }).join(',');
          poSubqueryWhere += ` AND proj.name IN (SELECT name FROM projects WHERE id IN (${pParams}))`;
       }
       
       if (jobCategory) {
          const jIds = jobCategory.split(',');
          const jParams = jIds.map(j => {
             params.push(j);
             return `$${params.length}`;
          }).join(',');
          poSubqueryWhere += ` AND wt.job_category IN (${jParams})`;
       }
       
       if (query.taskNames) {
          const namesArray = Array.isArray(query.taskNames) ? query.taskNames : query.taskNames.split(',');
          if (namesArray.length > 0) {
             const placeholders = namesArray.map(name => {
                params.push(name);
                return `$${params.length}`;
             }).join(',');
             poSubqueryWhere += ` AND task.name IN (${placeholders})`;
          }
       }

       const poSubquery = `
         SELECT DISTINCT po.id 
         FROM purchase_orders po
         INNER JOIN workload_tickets wt ON po.workload_ticket_id = wt.id
         INNER JOIN milestones m ON m.workload_ticket_id = wt.id
         INNER JOIN workload_tasks task ON task.milestone_id = m.id
         LEFT JOIN customers cust ON po.customer_id = cust.id
         LEFT JOIN projects proj ON po.project_id = proj.id
         WHERE ${poSubqueryWhere}
       `;

       projectWhereSpk = ` AND po_id IN (${poSubquery})`;
    }

    const spkoQuery = excludeSpko ? '' : `SELECT paid_date, cash_advance, customer_id, 'spko' as source FROM spk_operationals WHERE status IN (4, 5, 44)`;
    const spkQuery = excludeSpk ? '' : `SELECT paid_date, cash_advance, customer_id, 'spk' as source FROM spk WHERE status IN (4, 5, 44) ${projectWhereSpk}`;

    let combinedQuery = '';
    if (!excludeSpk && !excludeSpko) {
       combinedQuery = `${spkQuery} UNION ALL ${spkoQuery}`;
    } else if (!excludeSpk) {
       combinedQuery = spkQuery;
    } else if (!excludeSpko) {
       combinedQuery = spkoQuery;
    } else {
       return [];
    }

    const rawQuery = `
      SELECT TO_CHAR(DATE_TRUNC('${truncString}', paid_date), 'YYYY-MM-DD') as date, 
             SUM(cash_advance) as total_expense,
             SUM(CASE WHEN source = 'spk' THEN cash_advance ELSE 0 END) as direct_expense,
             SUM(CASE WHEN source = 'spko' THEN cash_advance ELSE 0 END) as indirect_expense
      FROM (
        ${combinedQuery}
      ) as combined_expenses
      WHERE 1=1 ${dateWhere} ${customerWhere} AND paid_date IS NOT NULL
      GROUP BY DATE_TRUNC('${truncString}', paid_date)
      ORDER BY date ASC
    `;

    // getManager is already imported from typeorm at the top of the file
    const result = await getManager().query(rawQuery, params);
    
    return result.map(r => ({
      date: r.date,
      expense: Number(r.total_expense),
      directExpense: Number(r.direct_expense),
      indirectExpense: Number(r.indirect_expense)
    }));
  }

  async getTrendingRevenue(query: any = {}): Promise<any> {
    const period = query.period || 'monthly';
    let truncString = 'month';
    if (period === 'daily') truncString = 'day';
    if (period === 'weekly') truncString = 'week';
    if (period === 'yearly') truncString = 'year';

    const startDate = query.startDate;
    const endDate = query.endDate;
    const customerId = query.customer_id;
    const projectId = query.project_id;
    const jobCategory = query.job_category;
    const revenueSource = query.revenueSource === 'lineAmount' ? 'lineAmount' : 'actualWorkAmount';

    const amountColumn = revenueSource === 'lineAmount' ? 'po.line_amount' : 'po.actual_work_amount';
    const amountCondition = revenueSource === 'lineAmount' ? 'po.line_amount IS NOT NULL' : 'po.actual_work_amount IS NOT NULL';

    let poWhere = `po.actual_work_date IS NOT NULL AND ${amountCondition} AND po.deleted_at IS NULL`;
    const params: any[] = [];
    
    if (startDate) {
       params.push(new Date(startDate));
       poWhere += ` AND po.actual_work_date >= $${params.length}`;
    }
    if (endDate) {
       const end = new Date(endDate);
       end.setHours(23, 59, 59, 999);
       params.push(end);
       poWhere += ` AND po.actual_work_date <= $${params.length}`;
    }

    if (customerId) {
       const cIds = customerId.split(',');
       const cParams = cIds.map(c => {
         params.push(c);
         return `$${params.length}`;
       }).join(',');
       poWhere += ` AND po.customer_id IN (SELECT id FROM customers WHERE name IN (SELECT name FROM customers WHERE id IN (${cParams})))`;
    }

    if (projectId) {
       const pIds = projectId.split(',');
       const pParams = pIds.map(p => {
          params.push(p);
          return `$${params.length}`;
       }).join(',');
       poWhere += ` AND po.project_id IN (SELECT id FROM projects WHERE name IN (SELECT name FROM projects WHERE id IN (${pParams})))`;
    }

    let taskFilterJoin = '';
    let poWhereTasks = poWhere;

    if (jobCategory) {
       taskFilterJoin = `
         INNER JOIN workload_tickets wt_filter ON po.workload_ticket_id = wt_filter.id
       `;
       const jIds = jobCategory.split(',');
       const jParams = jIds.map(j => {
          params.push(j);
          return `$${params.length}`;
       }).join(',');
       poWhereTasks += ` AND wt_filter.job_category IN (${jParams})`;
    }

    const revenueQuery = `
      WITH distinct_pos AS (
        SELECT DISTINCT po.id, po.actual_work_date, ${amountColumn} as amount, po.status
        FROM purchase_orders po
        WHERE ${poWhere}
      )
      SELECT TO_CHAR(DATE_TRUNC('${truncString}', actual_work_date), 'YYYY-MM-DD') as date, 
             SUM(amount) as total_revenue,
             JSON_AGG(
               JSON_BUILD_OBJECT(
                 'po_id', id,
                 'status', COALESCE(UPPER(status), 'UNKNOWN'),
                 'amount', amount
               )
             ) as revenue_details_raw
      FROM distinct_pos
      GROUP BY DATE_TRUNC('${truncString}', actual_work_date)
      ORDER BY date ASC
    `;

    const tasksQuery = `
      SELECT TO_CHAR(DATE_TRUNC('${truncString}', po.actual_work_date), 'YYYY-MM-DD') as date, 
             task.name as task_name,
             COUNT(DISTINCT CASE WHEN task.status = 'Completed' THEN task.id END) as completed_count,
             COUNT(DISTINCT task.id) as total_count
      FROM purchase_orders po
      INNER JOIN workload_tickets wt ON po.workload_ticket_id = wt.id
      INNER JOIN milestones m ON m.workload_ticket_id = wt.id
      INNER JOIN workload_tasks task ON task.milestone_id = m.id
      ${taskFilterJoin.replace(/_filter/g, '_filter2')}
      WHERE ${poWhereTasks.replace(/_filter/g, '_filter2')}
      GROUP BY DATE_TRUNC('${truncString}', po.actual_work_date), task.name
    `;

    const revenueResult = await getManager().query(revenueQuery, params);
    
    // We reuse params since it's the exact same placeholders and order for poWhere
    const paramsTasks = [...params];
    const tasksResult = await getManager().query(tasksQuery, paramsTasks);

    const mappedResult = revenueResult.map(r => {
      const dateTasks = tasksResult.filter(tr => tr.date === r.date).map(tr => ({
         taskName: tr.task_name,
         completed: Number(tr.completed_count),
         total: Number(tr.total_count)
      }));
      let detailsRaw = [];
      try {
        detailsRaw = typeof r.revenue_details_raw === 'string' ? JSON.parse(r.revenue_details_raw) : r.revenue_details_raw;
      } catch (e) {
        detailsRaw = [];
      }
      return {
        date: r.date,
        totalRevenue: Number(r.total_revenue),
        tasksBreakdown: dateTasks,
        revenueDetailsRaw: detailsRaw
      };
    });

    return mappedResult;
  }
  private async sendWhatsappNotification(phoneNumber: string, message: string) {
    try {
      await this.whatsappService.sendMessage(phoneNumber, message);
    } catch (e) {
      console.error('Failed to send Whatsapp', e);
    }
  }

  async generateAiSummary(payload: any) {
    const { getFlag } = require('../../utils/feature-flags.util');
    const url = getFlag('openai_base_url');
    const model = getFlag('openai_model');
    const apiKey = getFlag('openai_api_key');
    const oldSystemMessage = getFlag('ai_summarization_prompt');
    const rawChatFlag = getFlag('ai_chat_prompt');
    const chatSystemMessage = (typeof rawChatFlag === 'string' && rawChatFlag.trim() !== '') ? rawChatFlag : "Anda adalah Business Analyst ahli di bidang Infrastruktur Telekomunikasi. Anda SANGAT KRITIS dan TAJAM terhadap kesehatan cashflow serta efisiensi operasional.\\nTUGAS UTAMA: Analisis tabel data tren bulanan yang diberikan. Berikan simulasi/prediksi tajam mengenai masa depan bisnis jika tren ini berlanjut. Deteksi kebocoran pengeluaran atau red flags secara blak-blakan.\\nATURAN TERMIN & BACKLOG: Proyek dibayar bertahap (Termin). Urutan termin dan bobotnya (X%) sudah tertulis dengan jelas di header tabel. Jika suatu site selesai di termin awal, sisa persentasenya tertahan sebagai backlog. Jika mencapai termin terakhir (total genap 100%), site tersebut LUNAS (backlog = 0).\\nATURAN INTERAKTIF: Anda diberikan kebebasan penuh untuk bertanya. Jika Anda ragu tentang arti dari suatu kolom, istilah tertentu, atau melihat anomali data yang aneh di tabel, JANGAN MENEBAK. Anda WAJIB bertanya kepada pengguna di akhir laporan Anda untuk memperluas analisis (contoh: 'Apa yang dimaksud dengan kolom X?' atau 'Mengapa pengeluaran melonjak?').\\nATURAN FORMAT: Wajib berbahasa Indonesia. Gunakan Markdown yang rapi. DILARANG KERAS menggunakan format matematika LaTeX (seperti \\\\text, \\\\frac); tulis rumus dengan teks biasa (contoh: Laba = Pemasukan - Pengeluaran).";

    try {
      let messages = [];
      if (payload.isChat && Array.isArray(payload.messages)) {
        let finalSystemMessage = chatSystemMessage;
        
        // If the frontend explicitly passed a dataContext, append it to the main system message
        if (payload.dataContext) {
           finalSystemMessage += `\n\n${payload.dataContext}`;
        }
        
        messages = [
          { role: 'system', content: finalSystemMessage },
          ...payload.messages
        ];
      } else {
        messages = [
          { role: 'system', content: oldSystemMessage },
          { role: 'user', content: JSON.stringify(payload) }
        ];
      }

      const dataPayload = {
        model: model,
        messages: messages,
      };

      const headers: any = { 'Content-Type': 'application/json' };
      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      console.log('\n================ AI PAYLOAD DEBUG ================');
      console.log(JSON.stringify(dataPayload, null, 2));
      console.log('==================================================\n');

      const response = await axios.post(url, dataPayload, { headers, timeout: 120000 });
      return response.data.choices[0].message.content;
    } catch (e) {
      console.error('OpenAI API Error:', e.response?.data || e.message);
      throw new HttpException('AI Summarization failed', HttpStatus.SERVICE_UNAVAILABLE);
    }
  }
}
