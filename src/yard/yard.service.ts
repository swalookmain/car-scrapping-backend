import { BadRequestException, Inject, Injectable, Logger, NotFoundException, OnModuleInit, forwardRef } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import type { LoggerService } from '@nestjs/common';
import { Types } from 'mongoose';
import { YardVehicleRepository } from './yard-vehicle.repository';
import { YardMovementRepository } from './yard-movement.repository';
import { YardZoneRepository } from './yard-zone.repository';
import { InvoiceRepository } from 'src/invoice/invoice.repository';
import { VehicleInvoiceRepository } from 'src/invoice/vehicle-invoice.repository';
import { AuditLogService } from 'src/audit-log/audit-log.service';
import { AuthenticatedUser } from 'src/common/interface/authenticated-user.interface';
import { sanitizeObject, validateObjectId } from 'src/common/utils/security.util';
import { getPagination } from 'src/common/utils/pagination.util';
import { dateWindowFilter } from 'src/common/utils/date-range.util';
import { PaginatedResponse } from 'src/common/interface/paginated-response.interface';
import { YardVehicleStatus } from 'src/common/enum/yardVehicleStatus.enum';
import { YardSourceType } from 'src/common/enum/yardSourceType.enum';
import { VechicleStatus } from 'src/common/enum/vechicleStatus.enum';
import { AuditAction } from 'src/common/enum/audit.enum';
import { QueryYardVehicleDto } from './dto/query-yard-vehicle.dto';
import { UpdateYardVehicleStatusDto } from './dto/update-yard-vehicle-status.dto';
import { CreateYardZoneDto } from './dto/create-yard-zone.dto';
import { AddFromAuctionDto } from './dto/add-from-auction.dto';
import { AuctionLotRepository } from 'src/auction/auction-lot.repository';
import { AuctionVehicleRepository } from 'src/auction/auction-vehicle.repository';
import { AuctionRepository } from 'src/auction/auction.repository';
import { LeadService } from 'src/lead/lead.service';
import { LiftingService } from 'src/lifting/lifting.service';
import { BooksPeriodService } from 'src/organizations/books-period.service';
import { LotOutcomeStatus } from 'src/common/enum/lotOutcomeStatus.enum';
import { getYardReadiness } from 'src/auction/lifecycle/lot-journey.util';
import {
  andMongoFilters,
  isStaffUser,
  sameOrganization,
  staffInvoiceOwnerFilter,
  staffOwnsInvoiceRecord,
  staffYardOwnerFilter,
  extractIdString,
} from 'src/common/access/data-scope';
const DEFAULT_ZONES = [
  { name: 'Receiving', code: 'RECEIVING' },
  { name: 'Parking A', code: 'PARKING_A' },
  { name: 'Dismantling Bay', code: 'DISMANTLING_BAY' },
  { name: 'Exit', code: 'EXIT' },
];

@Injectable()
export class YardService implements OnModuleInit {
  private readonly bootstrapLogger = new Logger(YardService.name);

  constructor(
    private readonly yardVehicleRepository: YardVehicleRepository,
    private readonly yardMovementRepository: YardMovementRepository,
    private readonly yardZoneRepository: YardZoneRepository,
    private readonly invoiceRepository: InvoiceRepository,
    private readonly vehicleInvoiceRepository: VehicleInvoiceRepository,
    private readonly auctionLotRepository: AuctionLotRepository,
    private readonly auctionVehicleRepository: AuctionVehicleRepository,
    private readonly auctionRepository: AuctionRepository,
    @Inject(forwardRef(() => LeadService))
    private readonly leadService: LeadService,
    private readonly liftingService: LiftingService,
    private readonly auditLogService: AuditLogService,
    @Inject(WINSTON_MODULE_NEST_PROVIDER)
    private readonly logger: LoggerService,
    private readonly booksPeriodService: BooksPeriodService,
  ) {}

  async onModuleInit() {
    try {
      const invoiceChanged =
        await this.yardVehicleRepository.ensureVehicleInvoicePartialUniqueIndex();
      if (invoiceChanged.length > 0) {
        this.bootstrapLogger.warn(
          `Yard vehicleInvoiceId index migration: ${invoiceChanged.join(', ')}`,
        );
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown yard index migration error';
      this.bootstrapLogger.error(
        `Failed to migrate yard vehicleInvoiceId index: ${message}`,
      );
    }

    try {
      const leadChanged =
        await this.yardVehicleRepository.ensureLeadIdPartialUniqueIndex();
      if (leadChanged.length > 0) {
        this.bootstrapLogger.warn(
          `Yard leadId index migration: ${leadChanged.join(', ')}`,
        );
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown yard index migration error';
      this.bootstrapLogger.error(
        `Failed to migrate yard leadId index: ${message}`,
      );
    }

    try {
      const auctionVehicleChanged =
        await this.yardVehicleRepository.ensureAuctionVehicleIdPartialUniqueIndex();
      if (auctionVehicleChanged.length > 0) {
        this.bootstrapLogger.warn(
          `Yard auctionVehicleId index migration: ${auctionVehicleChanged.join(', ')}`,
        );
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown yard index migration error';
      this.bootstrapLogger.error(
        `Failed to migrate yard auctionVehicleId index: ${message}`,
      );
    }
  }

  private getOrgId(user: AuthenticatedUser): string {
    if (!user.orgId) {
      throw new BadRequestException('Organization context is required');
    }
    return user.orgId;
  }

  private getUserId(user: AuthenticatedUser): Types.ObjectId {
    return new Types.ObjectId(validateObjectId(user.userId, 'User ID'));
  }

  private resolveSourceType(invoice: {
    leadId?: Types.ObjectId;
    auctionId?: Types.ObjectId;
  }): YardSourceType {
    if (invoice.auctionId) return YardSourceType.AUCTION;
    if (invoice.leadId) return YardSourceType.LEAD;
    return YardSourceType.DIRECT;
  }

  async ensureDefaultZones(orgId: string, userId: Types.ObjectId) {
    const existing = await this.yardZoneRepository.findAllByFilter({
      organizationId: new Types.ObjectId(orgId),
    });
    if (existing.length > 0) return;

    for (const zone of DEFAULT_ZONES) {
      await this.yardZoneRepository.create({
        organizationId: new Types.ObjectId(orgId),
        name: zone.name,
        code: zone.code,
        isActive: true,
        createdBy: userId,
      });
    }
  }

  async ensureYardEntryForLead(
    lead: {
      _id: Types.ObjectId;
      registrationNumber?: string;
      vehicleName?: string;
      variant?: string;
      codNumber?: string;
      expectedArrivalAt?: Date;
      status?: string;
    },
    authenticatedUser: AuthenticatedUser,
    options?: { promoteToAwaitingArrival?: boolean },
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    await this.ensureDefaultZones(orgId, userId);

    const existing = await this.yardVehicleRepository.findByLeadId(
      orgId,
      lead._id.toString(),
    );
    const registrationNumber = (
      lead.registrationNumber || 'PENDING'
    ).toUpperCase();

    if (existing) {
      const patch: Record<string, unknown> = {
        registrationNumber,
        make: lead.vehicleName,
        modelName: lead.variant,
        ...(lead.codNumber ? { codNumber: lead.codNumber } : {}),
        ...(lead.expectedArrivalAt
          ? { arrivedAt: lead.expectedArrivalAt }
          : {}),
        updatedBy: userId,
      };
      if (
        options?.promoteToAwaitingArrival &&
        existing.currentStatus === YardVehicleStatus.REGISTERED
      ) {
        patch.currentStatus = YardVehicleStatus.AWAITING_ARRIVAL;
      }
      await this.yardVehicleRepository.updateById(
        existing._id.toString(),
        patch,
      );
      return this.yardVehicleRepository.findById(existing._id.toString());
    }

    // Canonical vehicle id is created when lead vehicle details are first saved
    const initialStatus = options?.promoteToAwaitingArrival
      ? YardVehicleStatus.AWAITING_ARRIVAL
      : YardVehicleStatus.REGISTERED;

    const created = await this.yardVehicleRepository.create({
      organizationId: new Types.ObjectId(orgId),
      leadId: lead._id,
      registrationNumber,
      make: lead.vehicleName,
      modelName: lead.variant,
      sourceType: YardSourceType.LEAD,
      currentStatus: initialStatus,
      arrivedAt: lead.expectedArrivalAt,
      codNumber: lead.codNumber,
      createdBy: userId,
    });

    await this.recordMovement({
      orgId,
      yardVehicleId: created._id,
      fromStatus: undefined,
      toStatus: initialStatus,
      performedBy: userId,
      source: options?.promoteToAwaitingArrival
        ? 'LEAD_CLOSED'
        : 'LEAD_VEHICLE_INSERT',
      notes: options?.promoteToAwaitingArrival
        ? 'Promoted / ensured on deal close'
        : 'Canonical vehicle id created when lead vehicle details saved',
    });

    return created;
  }

  /**
   * Creates the canonical vehicle id when an auction vehicle is first inserted.
   * Parking later reuses this same yardVehicleId (does not create a new one).
   */
  async ensureYardEntryForAuctionVehicle(
    vehicle: {
      _id: Types.ObjectId;
      auctionId?: Types.ObjectId;
      lotId?: Types.ObjectId;
      registrationNumber?: string;
      vehicleNumber?: string;
      make?: string;
      vehicleModel?: string;
    },
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    await this.ensureDefaultZones(orgId, userId);

    const auctionVehicleId = vehicle._id.toString();
    const existing = await this.yardVehicleRepository.findByAuctionVehicleId(
      orgId,
      auctionVehicleId,
    );

    const registrationNumber = (
      vehicle.registrationNumber ||
      vehicle.vehicleNumber ||
      'PENDING'
    )
      .trim()
      .toUpperCase();

    if (existing) {
      await this.yardVehicleRepository.updateById(existing._id.toString(), {
        registrationNumber,
        make: vehicle.make,
        modelName: vehicle.vehicleModel,
        auctionId: vehicle.auctionId,
        lotId: vehicle.lotId,
        updatedBy: userId,
      });
      return this.yardVehicleRepository.findById(existing._id.toString());
    }

    const created = await this.yardVehicleRepository.create({
      organizationId: new Types.ObjectId(orgId),
      registrationNumber,
      make: vehicle.make,
      modelName: vehicle.vehicleModel,
      auctionId: vehicle.auctionId,
      lotId: vehicle.lotId,
      auctionVehicleId: vehicle._id,
      sourceType: YardSourceType.AUCTION,
      currentStatus: YardVehicleStatus.REGISTERED,
      createdBy: userId,
      updatedBy: userId,
    });

    await this.recordMovement({
      orgId,
      yardVehicleId: created._id,
      fromStatus: undefined,
      toStatus: YardVehicleStatus.REGISTERED,
      performedBy: userId,
      source: 'AUCTION_VEHICLE_INSERT',
      notes: 'Canonical vehicle id created when auction vehicle details saved',
    });

    return created;
  }

  async removeYardEntryForAuctionVehicleIfIdle(
    organizationId: string,
    auctionVehicleId: string,
  ) {
    const existing = await this.yardVehicleRepository.findByAuctionVehicleId(
      organizationId,
      auctionVehicleId,
    );
    if (!existing) return;
    const idle: YardVehicleStatus[] = [
      YardVehicleStatus.REGISTERED,
      YardVehicleStatus.AWAITING_ARRIVAL,
    ];
    if (!idle.includes(existing.currentStatus)) {
      throw new BadRequestException(
        'Cannot delete auction vehicle that is already in yard operations',
      );
    }
    await this.yardVehicleRepository.deleteById(existing._id.toString());
  }

  async ensureYardEntriesForInvoice(
    invoiceId: string,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const validInvoiceId = validateObjectId(invoiceId, 'Invoice ID');

    const invoice = await this.invoiceRepository.findById(validInvoiceId);
    if (!invoice) return;

    await this.ensureDefaultZones(orgId, userId);

    const vehicles = await this.vehicleInvoiceRepository.findAllByFilter({
      invoiceId: new Types.ObjectId(validInvoiceId),
      isDeleted: { $ne: true },
    });

    const sourceType = this.resolveSourceType(invoice);

    const leadId = invoice.leadId?.toString();
    const existingLeadYard = leadId
      ? await this.yardVehicleRepository.findByLeadId(orgId, leadId)
      : null;

    for (const vehicle of vehicles) {
      const vehicleInvoiceId = vehicle._id.toString();
      const existsByInvoice =
        await this.yardVehicleRepository.findByVehicleInvoiceId(
          vehicleInvoiceId,
        );
      if (existsByInvoice) continue;

      if (existingLeadYard && !existingLeadYard.vehicleInvoiceId) {
        await this.yardVehicleRepository.updateById(
          existingLeadYard._id.toString(),
          {
            vehicleInvoiceId: vehicle._id,
            invoiceId: new Types.ObjectId(validInvoiceId),
            updatedBy: userId,
          },
        );
        continue;
      }

      const auctionVehicleId = (
        vehicle as { auctionVehicleId?: Types.ObjectId }
      ).auctionVehicleId;
      if (auctionVehicleId) {
        const existsByAuction =
          await this.yardVehicleRepository.findByAuctionVehicleId(
            orgId,
            auctionVehicleId.toString(),
          );
        if (existsByAuction) {
          // Link purchase invoice IDs onto auction-parked yard row
          if (!existsByAuction.vehicleInvoiceId || !existsByAuction.invoiceId) {
            await this.yardVehicleRepository.updateById(
              existsByAuction._id.toString(),
              {
                vehicleInvoiceId: vehicle._id,
                invoiceId: new Types.ObjectId(validInvoiceId),
                updatedBy: userId,
              },
            );
          }
          continue;
        }
      }

      await this.yardVehicleRepository.create({
        organizationId: new Types.ObjectId(orgId),
        vehicleInvoiceId: vehicle._id,
        invoiceId: new Types.ObjectId(validInvoiceId),
        registrationNumber: vehicle.registration_number,
        make: vehicle.make,
        modelName: vehicle.model_name,
        leadId: invoice.leadId,
        auctionId: invoice.auctionId,
        lotId: (vehicle as { lotId?: Types.ObjectId }).lotId,
        auctionVehicleId,
        sourceType,
        currentStatus: YardVehicleStatus.AWAITING_ARRIVAL,
        createdBy: userId,
      });

      const created = await this.yardVehicleRepository.findByVehicleInvoiceId(
        vehicleInvoiceId,
      );
      if (created) {
        await this.recordMovement({
          orgId,
          yardVehicleId: created._id,
          fromStatus: undefined,
          toStatus: YardVehicleStatus.AWAITING_ARRIVAL,
          performedBy: userId,
          source: 'INVOICE_CONFIRMED',
          notes: 'Auto-created on purchase invoice confirmation',
        });
      }
    }
  }

  async backfillForInvoice(
    invoiceId: string,
    authenticatedUser: AuthenticatedUser,
  ) {
    await this.ensureYardEntriesForInvoice(invoiceId, authenticatedUser);
    return { message: 'Yard entries ensured for invoice vehicles' };
  }

  private assertTransition(
    from: YardVehicleStatus,
    to: YardVehicleStatus,
    options?: { viaStartDismantling?: boolean; viaCompleteDismantling?: boolean },
  ) {
    if (options?.viaStartDismantling) {
      if (from !== YardVehicleStatus.PARKED || to !== YardVehicleStatus.DISMANTLING_IN_PROGRESS) {
        throw new BadRequestException(
          'Dismantling can only be started for parked vehicles',
        );
      }
      return;
    }

    if (options?.viaCompleteDismantling) {
      if (
        from !== YardVehicleStatus.DISMANTLING_IN_PROGRESS ||
        to !== YardVehicleStatus.DISMANTLED
      ) {
        throw new BadRequestException(
          'Dismantling can only be completed from in-progress status',
        );
      }
      return;
    }

    const allowed: Partial<Record<YardVehicleStatus, YardVehicleStatus[]>> = {
      [YardVehicleStatus.REGISTERED]: [
        YardVehicleStatus.AWAITING_ARRIVAL,
        YardVehicleStatus.GATE_IN,
        YardVehicleStatus.PARKED,
      ],
      [YardVehicleStatus.AWAITING_ARRIVAL]: [
        YardVehicleStatus.GATE_IN,
        YardVehicleStatus.PARKED,
      ],
      [YardVehicleStatus.GATE_IN]: [YardVehicleStatus.PARKED],
      [YardVehicleStatus.PARKED]: [YardVehicleStatus.EXITED],
      [YardVehicleStatus.DISMANTLED]: [YardVehicleStatus.EXITED],
    };

    const next = allowed[from] ?? [];
    if (!next.includes(to)) {
      throw new BadRequestException(
        `Cannot transition yard status from ${from} to ${to}`,
      );
    }
  }

  private async recordMovement(params: {
    orgId: string;
    yardVehicleId: Types.ObjectId;
    fromStatus?: YardVehicleStatus;
    toStatus: YardVehicleStatus;
    fromZoneId?: Types.ObjectId;
    toZoneId?: Types.ObjectId;
    fromSlot?: string;
    toSlot?: string;
    notes?: string;
    reason?: string;
    source?: string;
    performedBy: Types.ObjectId;
  }) {
    await this.yardMovementRepository.create({
      organizationId: new Types.ObjectId(params.orgId),
      yardVehicleId: params.yardVehicleId,
      fromStatus: params.fromStatus,
      toStatus: params.toStatus,
      fromZoneId: params.fromZoneId,
      toZoneId: params.toZoneId,
      fromSlot: params.fromSlot,
      toSlot: params.toSlot,
      notes: params.notes,
      reason: params.reason,
      source: params.source,
      performedBy: params.performedBy,
    });
  }

  private async logAudit(
    user: AuthenticatedUser,
    action: AuditAction,
    resourceId: string,
    payload?: Record<string, unknown>,
  ) {
    try {
      await this.auditLogService.create(
        {
          actorId: this.getUserId(user),
          actorName: user.name,
          actorRole: user.role,
          organizationId: new Types.ObjectId(this.getOrgId(user)),
          action,
          resource: 'yard_vehicle',
          resourceId: new Types.ObjectId(resourceId),
          status: 'SUCCESS',
          payload,
        },
        user.role,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(`Yard audit log failed: ${msg}`, 'YardService');
    }
  }

  private async getYardVehicleForOrg(
    id: string,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const yardVehicle = await this.yardVehicleRepository.findById(id, [
      { path: 'currentZoneId', select: 'name code' },
      { path: 'invoiceId', select: 'invoiceNumber sellerName' },
    ]);
    if (!yardVehicle) {
      throw new NotFoundException('Yard vehicle not found');
    }
    if (!sameOrganization(yardVehicle.organizationId, orgId)) {
      throw new NotFoundException('Yard vehicle not found');
    }
    await this.assertStaffCanAccessYardVehicle(yardVehicle, authenticatedUser);
    return yardVehicle;
  }

  private async staffYardListFilter(authenticatedUser: AuthenticatedUser) {
    if (!isStaffUser(authenticatedUser)) {
      return null;
    }
    const orgId = this.getOrgId(authenticatedUser);
    const leadIds = await this.leadService.getOwnedLeadIds(authenticatedUser);
    const invoiceIds = await this.invoiceRepository.findIds(
      andMongoFilters(
        {
          organizationId: new Types.ObjectId(orgId),
          isDeleted: { $ne: true },
        },
        staffInvoiceOwnerFilter(authenticatedUser, leadIds),
      ),
    );
    const liftingYardIds =
      await this.liftingService.findAssignedYardVehicleIds(authenticatedUser);
    return staffYardOwnerFilter(
      authenticatedUser,
      leadIds,
      invoiceIds,
      liftingYardIds,
    );
  }

  private async assertStaffCanAccessYardVehicle(
    yardVehicle: {
      _id?: unknown;
      createdBy?: unknown;
      leadId?: unknown;
      invoiceId?: unknown;
      auctionId?: unknown;
    },
    authenticatedUser: AuthenticatedUser,
  ) {
    if (!isStaffUser(authenticatedUser)) {
      return;
    }
    if (extractIdString(yardVehicle.createdBy) === authenticatedUser.userId) {
      return;
    }
    // Auction yard vehicles are shared with org staff for parking/inventory/COD
    if (extractIdString(yardVehicle.auctionId)) {
      return;
    }
    const leadIds = await this.leadService.getOwnedLeadIds(authenticatedUser);
    const leadId = extractIdString(yardVehicle.leadId);
    if (leadId && leadIds.some((id) => id.toString() === leadId)) {
      return;
    }
    const invoiceId = extractIdString(yardVehicle.invoiceId);
    if (invoiceId) {
      const invoice = await this.invoiceRepository.findById(invoiceId);
      const owned = new Set(leadIds.map((id) => id.toString()));
      if (invoice && staffOwnsInvoiceRecord(invoice, authenticatedUser, owned)) {
        return;
      }
    }
    const yardId = extractIdString(yardVehicle._id);
    if (yardId) {
      const liftingYardIds =
        await this.liftingService.findAssignedYardVehicleIds(authenticatedUser);
      if (liftingYardIds.some((id) => id.toString() === yardId)) {
        return;
      }
    }
    throw new NotFoundException('Yard vehicle not found');
  }

  async findAll(
    query: QueryYardVehicleDto,
    authenticatedUser: AuthenticatedUser,
  ): Promise<PaginatedResponse<unknown>> {
    const orgId = this.getOrgId(authenticatedUser);
    const { page, limit } = getPagination(query.page, query.limit);
    // REGISTERED = canonical id only (not yet in yard ops). Hide from default board.
    const statusFilter = query.status
      ? { currentStatus: query.status }
      : { currentStatus: { $ne: YardVehicleStatus.REGISTERED } };

    const filter = andMongoFilters(
      {
        organizationId: new Types.ObjectId(orgId),
        ...statusFilter,
        ...(query.invoiceId
          ? {
              invoiceId: new Types.ObjectId(
                validateObjectId(query.invoiceId, 'Invoice ID'),
              ),
            }
          : {}),
        ...(query.zoneId
          ? {
              currentZoneId: new Types.ObjectId(
                validateObjectId(query.zoneId, 'Zone ID'),
              ),
            }
          : {}),
        ...(query.registrationNumber?.trim()
          ? {
              registrationNumber: {
                $regex: query.registrationNumber.trim(),
                $options: 'i',
              },
            }
          : {}),
      },
      await this.staffYardListFilter(authenticatedUser),
      dateWindowFilter('arrivedAt', query.fromDate, query.toDate, 'createdAt'),
    );

    const { data, total } = await this.yardVehicleRepository.findPaginated(
      filter,
      page,
      limit,
      { createdAt: -1 },
      [{ path: 'currentZoneId', select: 'name code' }],
    );

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async findOne(id: string, authenticatedUser: AuthenticatedUser) {
    return this.getYardVehicleForOrg(
      validateObjectId(id, 'Yard vehicle ID'),
      authenticatedUser,
    );
  }

  async findByVehicleInvoiceId(
    vehicleInvoiceId: string,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const validId = validateObjectId(vehicleInvoiceId, 'Vehicle invoice ID');
    const yardVehicle = await this.yardVehicleRepository.findByVehicleInvoiceId(
      validId,
    );
    if (!yardVehicle) {
      return null;
    }
    if (!sameOrganization(yardVehicle.organizationId, orgId)) {
      throw new NotFoundException('Yard vehicle not found');
    }
    await this.assertStaffCanAccessYardVehicle(yardVehicle, authenticatedUser);
    return this.yardVehicleRepository.findById(yardVehicle._id.toString(), [
      { path: 'currentZoneId', select: 'name code' },
    ]);
  }

  async getMovements(yardVehicleId: string, authenticatedUser: AuthenticatedUser) {
    const yardVehicle = await this.getYardVehicleForOrg(
      validateObjectId(yardVehicleId, 'Yard vehicle ID'),
      authenticatedUser,
    );
    return this.yardMovementRepository.findByYardVehicleId(
      yardVehicle._id.toString(),
    );
  }

  /**
   * Auction vehicles may only enter the yard (GATE_IN / PARKED) once their lot
   * is Deal Done, fully paid, and has a gate pass uploaded. Applies to every
   * path that moves a vehicle into the yard, not only "add from auction".
   */
  private async assertAuctionLotReadyForYard(
    orgId: string,
    yardVehicle: { sourceType?: string; lotId?: Types.ObjectId | string | null },
  ) {
    if (yardVehicle.sourceType !== YardSourceType.AUCTION || !yardVehicle.lotId) {
      return;
    }
    const lot = await this.auctionLotRepository.findByOrgAndId(
      orgId,
      yardVehicle.lotId.toString(),
    );
    if (!lot) {
      throw new NotFoundException('Auction lot not found');
    }
    const readiness = getYardReadiness(lot);
    if (!readiness.ready) {
      throw new BadRequestException(readiness.blockedReason);
    }
  }

  async updateStatus(
    id: string,
    dto: UpdateYardVehicleStatusDto,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const sanitized = sanitizeObject(dto) as UpdateYardVehicleStatusDto;
    const yardVehicle = await this.getYardVehicleForOrg(
      validateObjectId(id, 'Yard vehicle ID'),
      authenticatedUser,
    );

    const fromStatus = yardVehicle.currentStatus;
    const toStatus = sanitized.status;

    if (
      fromStatus === toStatus &&
      !sanitized.zoneId &&
      !sanitized.slot &&
      sanitized.grossWeightKg === undefined &&
      !sanitized.arrivedAt &&
      sanitized.codNumber === undefined
    ) {
      return yardVehicle;
    }

    if (fromStatus !== toStatus) {
      this.assertTransition(fromStatus, toStatus);
      if (
        toStatus === YardVehicleStatus.GATE_IN ||
        toStatus === YardVehicleStatus.PARKED
      ) {
        await this.assertAuctionLotReadyForYard(orgId, yardVehicle);
      }
    }

    if (toStatus === YardVehicleStatus.PARKED && !sanitized.zoneId && fromStatus !== toStatus) {
      throw new BadRequestException('Zone is required when parking a vehicle');
    }

    const updateData: Record<string, unknown> = {
      currentStatus: toStatus,
      updatedBy: userId,
    };

    let toZoneId: Types.ObjectId | undefined;
    if (sanitized.zoneId) {
      toZoneId = new Types.ObjectId(validateObjectId(sanitized.zoneId, 'Zone ID'));
      const zone = await this.yardZoneRepository.findById(sanitized.zoneId);
      if (!zone || zone.organizationId?.toString() !== orgId) {
        throw new BadRequestException('Invalid yard zone');
      }
      updateData.currentZoneId = toZoneId;
    }
    if (sanitized.slot !== undefined) {
      updateData.currentSlot = sanitized.slot?.trim() || undefined;
    }
    if (sanitized.grossWeightKg !== undefined) {
      updateData.grossWeightKg = sanitized.grossWeightKg;
    }
    if (sanitized.arrivedAt) {
      await this.booksPeriodService.assertOpen(orgId, sanitized.arrivedAt, 'Arrival date');
      updateData.arrivedAt = new Date(sanitized.arrivedAt);
    }
    if (sanitized.codNumber !== undefined) {
      updateData.codNumber = sanitized.codNumber?.trim() || undefined;
    }

    const now = new Date();
    if (fromStatus !== toStatus) {
      if (toStatus === YardVehicleStatus.GATE_IN) updateData.gateInAt = now;
      if (toStatus === YardVehicleStatus.PARKED) updateData.parkedAt = now;
      if (toStatus === YardVehicleStatus.EXITED) updateData.exitedAt = now;
    }

    const updated = await this.yardVehicleRepository.updateById(
      yardVehicle._id.toString(),
      updateData,
    );

    if (sanitized.grossWeightKg !== undefined && yardVehicle.vehicleInvoiceId) {
      await this.vehicleInvoiceRepository.updateById(
        yardVehicle.vehicleInvoiceId.toString(),
        { grossWeightKg: sanitized.grossWeightKg },
      );
    }

    if (
      toStatus === YardVehicleStatus.GATE_IN ||
      toStatus === YardVehicleStatus.PARKED
    ) {
      await this.liftingService.completeByYardVehicleId(
        yardVehicle._id.toString(),
      );
    }

    if (fromStatus !== toStatus) {
      await this.recordMovement({
        orgId,
        yardVehicleId: yardVehicle._id,
        fromStatus,
        toStatus,
        fromZoneId: yardVehicle.currentZoneId as Types.ObjectId | undefined,
        toZoneId,
        fromSlot: yardVehicle.currentSlot,
        toSlot: sanitized.slot,
        notes: sanitized.notes,
        source: 'YARD_UI',
        performedBy: userId,
      });

      await this.logAudit(authenticatedUser, AuditAction.YARD_STATUS_UPDATE, id, {
        fromStatus,
        toStatus,
      });
    }

    return updated;
  }

  async startDismantling(
    yardVehicleId: string,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const yardVehicle = await this.getYardVehicleForOrg(
      validateObjectId(yardVehicleId, 'Yard vehicle ID'),
      authenticatedUser,
    );

    const fromStatus = yardVehicle.currentStatus;
    const toStatus = YardVehicleStatus.DISMANTLING_IN_PROGRESS;
    this.assertTransition(fromStatus, toStatus, { viaStartDismantling: true });

    const now = new Date();
    const updated = await this.yardVehicleRepository.updateById(
      yardVehicle._id.toString(),
      {
        currentStatus: toStatus,
        dismantlingStartedAt: now,
        updatedBy: userId,
      },
    );

    const vehicleInvoiceId = yardVehicle.vehicleInvoiceId?.toString();
    if (vehicleInvoiceId) {
      await this.vehicleInvoiceRepository.updateById(vehicleInvoiceId, {
        vechicleStatus: VechicleStatus.DISMANTLING_IN_PROGRESS,
      });
    }

    await this.recordMovement({
      orgId,
      yardVehicleId: yardVehicle._id,
      fromStatus,
      toStatus,
      fromZoneId: yardVehicle.currentZoneId as Types.ObjectId | undefined,
      toZoneId: yardVehicle.currentZoneId as Types.ObjectId | undefined,
      fromSlot: yardVehicle.currentSlot,
      toSlot: yardVehicle.currentSlot,
      source: 'DISMANTLE_START',
      performedBy: userId,
    });

    await this.logAudit(
      authenticatedUser,
      AuditAction.YARD_DISMANTLING_START,
      yardVehicle._id.toString(),
    );

    return updated;
  }

  /** @deprecated Prefer assertCanCreateInventoryByYardVehicleId */
  async assertCanCreateInventory(vehicleInvoiceId: string) {
    const yardVehicle =
      await this.yardVehicleRepository.findByVehicleInvoiceId(vehicleInvoiceId);
    if (!yardVehicle) return;
    this.assertYardReadyForInventory(yardVehicle.currentStatus);
  }

  async assertCanCreateInventoryByYardVehicleId(yardVehicleId: string) {
    const yardVehicle = await this.yardVehicleRepository.findById(yardVehicleId);
    if (!yardVehicle) {
      throw new NotFoundException(
        'No yard record for this vehicle. Park it in Yard first.',
      );
    }
    this.assertYardReadyForInventory(yardVehicle.currentStatus);
    return yardVehicle;
  }

  private assertYardReadyForInventory(status: YardVehicleStatus) {
    const allowed: YardVehicleStatus[] = [
      YardVehicleStatus.DISMANTLING_IN_PROGRESS,
      YardVehicleStatus.DISMANTLED,
    ];
    if (!allowed.includes(status)) {
      throw new BadRequestException(
        'Vehicle must be in dismantling progress. Start dismantling from Yard or Inventory first.',
      );
    }
  }

  async completeDismantling(
    yardVehicleOrVehicleInvoiceId: string,
    authenticatedUser: AuthenticatedUser,
    dismantledAt?: string,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const validId = validateObjectId(
      yardVehicleOrVehicleInvoiceId,
      'Yard vehicle ID',
    );

    let yardVehicle = await this.yardVehicleRepository.findById(validId);
    if (!yardVehicle) {
      yardVehicle =
        await this.yardVehicleRepository.findByVehicleInvoiceId(validId);
    }
    if (!yardVehicle) return;

    if (!sameOrganization(yardVehicle.organizationId, orgId)) {
      throw new NotFoundException('Yard vehicle not found');
    }
    await this.assertStaffCanAccessYardVehicle(yardVehicle, authenticatedUser);

    const vehicleInvoiceId = yardVehicle.vehicleInvoiceId?.toString();
    if (vehicleInvoiceId) {
      const vehicleDoc =
        await this.vehicleInvoiceRepository.findById(vehicleInvoiceId);
      if (!vehicleDoc?.grossWeightKg && !yardVehicle.grossWeightKg) {
        this.logger.warn(
          `Vehicle ${vehicleInvoiceId} dismantled without grossWeightKg — FORM-3 export will be blocked until set`,
          'YardService',
        );
      }
    } else if (!yardVehicle.grossWeightKg) {
      this.logger.warn(
        `Yard vehicle ${yardVehicle._id.toString()} dismantled without grossWeightKg — FORM-3 export will be blocked until set`,
        'YardService',
      );
    }

    const fromStatus = yardVehicle.currentStatus;
    const toStatus = YardVehicleStatus.DISMANTLED;

    if (fromStatus === YardVehicleStatus.DISMANTLED) return;

    this.assertTransition(fromStatus, toStatus, { viaCompleteDismantling: true });

    const dismantledOn = dismantledAt ? new Date(dismantledAt) : new Date();
    await this.booksPeriodService.assertOpen(orgId, dismantledOn, 'Dismantle date');
    await this.yardVehicleRepository.updateById(yardVehicle._id.toString(), {
      currentStatus: toStatus,
      dismantledAt: dismantledOn,
      updatedBy: userId,
    });

    if (vehicleInvoiceId) {
      await this.vehicleInvoiceRepository.updateById(vehicleInvoiceId, {
        vechicleStatus: VechicleStatus.DISMANTLED,
      });
    }

    await this.recordMovement({
      orgId,
      yardVehicleId: yardVehicle._id,
      fromStatus,
      toStatus,
      source: 'INVENTORY_COMPLETE',
      performedBy: userId,
    });

    await this.logAudit(
      authenticatedUser,
      AuditAction.YARD_DISMANTLING_COMPLETE,
      yardVehicle._id.toString(),
    );
  }

  async getDashboardSummary(authenticatedUser: AuthenticatedUser) {
    const orgId = this.getOrgId(authenticatedUser);
    const statuses = Object.values(YardVehicleStatus);
    const counts = await Promise.all(
      statuses.map(async (status) => ({
        status,
        count: await this.yardVehicleRepository.countByStatus(orgId, status),
      })),
    );
    const total = counts.reduce((sum, item) => sum + item.count, 0);
    return { total, byStatus: counts };
  }

  async getZones(authenticatedUser: AuthenticatedUser) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    await this.ensureDefaultZones(orgId, userId);
    return this.yardZoneRepository.findAllByFilter({
      organizationId: new Types.ObjectId(orgId),
      isActive: true,
    });
  }

  async createZone(
    dto: CreateYardZoneDto,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const sanitized = sanitizeObject(dto) as CreateYardZoneDto;
    return this.yardZoneRepository.create({
      organizationId: new Types.ObjectId(orgId),
      name: sanitized.name.trim(),
      code: sanitized.code.trim().toUpperCase(),
      isActive: true,
      createdBy: userId,
    });
  }

  async getEligibleAuctionLots(authenticatedUser: AuthenticatedUser) {
    const orgId = this.getOrgId(authenticatedUser);
    const lots = await this.auctionLotRepository.findAllByFilter({
      organizationId: new Types.ObjectId(orgId),
      outcomeStatus: LotOutcomeStatus.DEAL_DONE,
    });

    if (!lots.length) {
      return { auctions: [] };
    }

    const auctionIds = [
      ...new Set(lots.map((lot) => lot.auctionId.toString())),
    ];
    const auctions = await this.auctionRepository.findAllByFilter({
      _id: { $in: auctionIds.map((id) => new Types.ObjectId(id)) },
      organizationId: new Types.ObjectId(orgId),
    });
    const auctionMap = new Map(
      auctions.map((a) => [a._id.toString(), a]),
    );

    const allVehicles = await this.auctionVehicleRepository.findAllByFilter({
      organizationId: new Types.ObjectId(orgId),
      lotId: { $in: lots.map((l) => l._id) },
    });

    const vehicleIds = allVehicles.map((v) => v._id.toString());
    const existingYard =
      await this.yardVehicleRepository.findByAuctionVehicleIds(
        orgId,
        vehicleIds,
      );
    // Vehicle id exists from auction insert (REGISTERED). "Already in yard"
    // means physically parked / beyond — still allow parking REGISTERED rows.
    const parkedStatuses = new Set<YardVehicleStatus>([
      YardVehicleStatus.GATE_IN,
      YardVehicleStatus.PARKED,
      YardVehicleStatus.DISMANTLING_IN_PROGRESS,
      YardVehicleStatus.DISMANTLED,
      YardVehicleStatus.EXITED,
    ]);
    const alreadyParkedSet = new Set(
      existingYard
        .filter((y) => parkedStatuses.has(y.currentStatus))
        .map((y) => y.auctionVehicleId?.toString())
        .filter(Boolean) as string[],
    );

    const vehiclesByLot = new Map<string, typeof allVehicles>();
    for (const vehicle of allVehicles) {
      const lotKey = vehicle.lotId.toString();
      const list = vehiclesByLot.get(lotKey) || [];
      list.push(vehicle);
      vehiclesByLot.set(lotKey, list);
    }

    const lotsByAuction = new Map<string, typeof lots>();
    for (const lot of lots) {
      const key = lot.auctionId.toString();
      const list = lotsByAuction.get(key) || [];
      list.push(lot);
      lotsByAuction.set(key, list);
    }

    const result = auctionIds
      .map((auctionId) => {
        const auction = auctionMap.get(auctionId);
        if (!auction) return null;
        const auctionLots = (lotsByAuction.get(auctionId) || []).map((lot) => {
          const lotVehicles = vehiclesByLot.get(lot._id.toString()) || [];
          return {
            id: lot._id.toString(),
            lotNumber: lot.lotNumber,
            lotName: lot.lotName,
            vehicleCount: lot.vehicleCount,
            outcomeStatus: lot.outcomeStatus,
            readyForYard: getYardReadiness(lot).ready,
            blockedReason: getYardReadiness(lot).blockedReason ?? null,
            vehicles: lotVehicles.map((v) => {
              const id = v._id.toString();
              return {
                id,
                registrationNumber:
                  v.registrationNumber || v.vehicleNumber || '',
                make: v.make || '',
                model: v.vehicleModel || '',
                variant: v.variant || '',
                vehicleType: v.vehicleType || '',
                alreadyInYard: alreadyParkedSet.has(id),
                yardVehicleId:
                  existingYard
                    .find((y) => y.auctionVehicleId?.toString() === id)
                    ?._id?.toString() || null,
              };
            }),
          };
        });
        return {
          id: auctionId,
          auctionNumber: auction.auctionNumber,
          buyerReferenceNumber: auction.buyerReferenceNumber,
          status: auction.status,
          lots: auctionLots,
        };
      })
      .filter(Boolean);

    return { auctions: result };
  }

  async addFromAuction(
    dto: AddFromAuctionDto,
    authenticatedUser: AuthenticatedUser,
  ) {
    const orgId = this.getOrgId(authenticatedUser);
    const userId = this.getUserId(authenticatedUser);
    const sanitized = sanitizeObject(dto) as AddFromAuctionDto;
    const lotId = validateObjectId(sanitized.lotId, 'Lot ID');
    const zoneId = validateObjectId(sanitized.zoneId, 'Zone ID');

    await this.ensureDefaultZones(orgId, userId);

    const lot = await this.auctionLotRepository.findByOrgAndId(orgId, lotId);
    if (!lot) {
      throw new NotFoundException('Auction lot not found');
    }
    if (lot.outcomeStatus !== LotOutcomeStatus.DEAL_DONE) {
      throw new BadRequestException(
        'Only confirmed (DEAL_DONE) lots can be added to the yard',
      );
    }
    const readiness = getYardReadiness(lot);
    if (!readiness.ready) {
      throw new BadRequestException(readiness.blockedReason);
    }

    const zone = await this.yardZoneRepository.findById(zoneId);
    if (!zone || zone.organizationId?.toString() !== orgId) {
      throw new BadRequestException('Invalid yard zone');
    }

    const lotVehicles = await this.auctionVehicleRepository.findByLot(
      orgId,
      lotId,
    );
    if (!lotVehicles.length) {
      throw new BadRequestException('No vehicles found on this lot');
    }

    const requestedIds = Array.isArray(sanitized.auctionVehicleIds)
      ? sanitized.auctionVehicleIds.map((id) =>
          validateObjectId(id, 'Auction vehicle ID'),
        )
      : [];

    let targets = lotVehicles;
    if (requestedIds.length > 0) {
      const allowed = new Set(lotVehicles.map((v) => v._id.toString()));
      const invalid = requestedIds.filter((id) => !allowed.has(id));
      if (invalid.length) {
        throw new BadRequestException(
          'One or more vehicles do not belong to this lot',
        );
      }
      const want = new Set(requestedIds);
      targets = lotVehicles.filter((v) => want.has(v._id.toString()));
    }

    const existingYard =
      await this.yardVehicleRepository.findByAuctionVehicleIds(
        orgId,
        targets.map((v) => v._id.toString()),
      );
    const existingByAuction = new Map(
      existingYard
        .filter((y) => y.auctionVehicleId)
        .map((y) => [y.auctionVehicleId!.toString(), y]),
    );

    const toZoneId = new Types.ObjectId(zoneId);
    const now = new Date();
    const parked: unknown[] = [];
    let skipped = 0;

    for (const vehicle of targets) {
      const auctionVehicleId = vehicle._id.toString();
      const registrationNumber = (
        vehicle.registrationNumber ||
        vehicle.vehicleNumber ||
        ''
      ).trim();
      if (!registrationNumber) {
        throw new BadRequestException(
          `Vehicle ${auctionVehicleId} is missing a registration / vehicle number`,
        );
      }

      try {
        let yardRow = existingByAuction.get(auctionVehicleId);
        // Ensure canonical vehicle exists (id created at auction insert)
        if (!yardRow) {
          const ensured = await this.ensureYardEntryForAuctionVehicle(
            vehicle,
            authenticatedUser,
          );
          if (!ensured) {
            throw new BadRequestException(
              `Failed to resolve yard vehicle for auction vehicle ${auctionVehicleId}`,
            );
          }
          yardRow = ensured;
        }

        if (yardRow.currentStatus === YardVehicleStatus.PARKED) {
          skipped += 1;
          continue;
        }

        const fromStatus = yardRow.currentStatus;
        this.assertTransition(fromStatus, YardVehicleStatus.PARKED);

        const updated = await this.yardVehicleRepository.updateById(
          yardRow._id.toString(),
          {
            currentStatus: YardVehicleStatus.PARKED,
            currentZoneId: toZoneId,
            currentSlot: sanitized.slot?.trim() || undefined,
            parkedAt: now,
            ...(sanitized.grossWeightKg !== undefined
              ? { grossWeightKg: sanitized.grossWeightKg }
              : {}),
            ...(sanitized.notes?.trim()
              ? { remarks: sanitized.notes.trim() }
              : {}),
            registrationNumber: registrationNumber.toUpperCase(),
            make: vehicle.make,
            modelName: vehicle.vehicleModel,
            updatedBy: userId,
          },
        );

        await this.recordMovement({
          orgId,
          yardVehicleId: yardRow._id,
          fromStatus,
          toStatus: YardVehicleStatus.PARKED,
          toZoneId,
          toSlot: sanitized.slot,
          notes: sanitized.notes,
          source: 'AUCTION_MANUAL_PARK',
          performedBy: userId,
        });

        await this.logAudit(
          authenticatedUser,
          AuditAction.YARD_STATUS_UPDATE,
          yardRow._id.toString(),
          {
            fromStatus,
            toStatus: YardVehicleStatus.PARKED,
            source: 'AUCTION_MANUAL_PARK',
            lotId,
            auctionVehicleId,
          },
        );

        parked.push(updated || yardRow);
      } catch (error) {
        if (
          error instanceof BadRequestException ||
          error instanceof NotFoundException
        ) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('E11000') && message.includes('auctionVehicleId')) {
          skipped += 1;
          continue;
        }
        if (message.includes('E11000') && message.includes('vehicleInvoiceId')) {
          throw new BadRequestException(
            'Yard index still blocks auction parking without invoice. Restart the API so index migration can run, then retry.',
          );
        }
        if (message.includes('E11000') && message.includes('leadId')) {
          throw new BadRequestException(
            'Yard index still blocks auction parking without lead. Restart the API so index migration can run, then retry.',
          );
        }
        throw error;
      }
    }

    return {
      message: `Parked ${parked.length} vehicle(s)${skipped ? `, skipped ${skipped} already parked` : ''}`,
      created: parked.length,
      skipped,
      vehicles: parked,
    };
  }
}
