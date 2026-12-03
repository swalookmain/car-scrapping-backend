import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { YardVehicleStatus } from 'src/common/enum/yardVehicleStatus.enum';
import { YardSourceType } from 'src/common/enum/yardSourceType.enum';
import { Invoice } from 'src/invoice/invoice.schema';

/**
 * Canonical vehicle record for the organization.
 * `_id` (yardVehicleId) is the one vehicle id used by inventory, COD, and sales.
 * Purchase invoice / vehicle-invoice links are optional metadata only.
 */
@Schema({ timestamps: true })
export class YardVehicle extends Document {
  @Prop({ type: Types.ObjectId, ref: 'organizations', required: true })
  organizationId: Types.ObjectId;

  /** Optional purchase vehicle-invoice link (not vehicle identity) */
  @Prop({ type: Types.ObjectId, ref: 'VechileInvoice' })
  vehicleInvoiceId?: Types.ObjectId;

  /** Optional purchase invoice link (not vehicle identity) */
  @Prop({ type: Types.ObjectId, ref: Invoice.name })
  invoiceId?: Types.ObjectId;

  @Prop({ type: String, required: true, trim: true })
  registrationNumber: string;

  @Prop({ type: String, trim: true })
  make?: string;

  @Prop({ type: String, trim: true })
  modelName?: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead' })
  leadId?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Auction' })
  auctionId?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'AuctionLot' })
  lotId?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'AuctionVehicle' })
  auctionVehicleId?: Types.ObjectId;

  @Prop({ enum: YardSourceType, required: true })
  sourceType: YardSourceType;

  @Prop({ enum: YardVehicleStatus, required: true, default: YardVehicleStatus.AWAITING_ARRIVAL })
  currentStatus: YardVehicleStatus;

  @Prop({ type: Types.ObjectId, ref: 'YardZone' })
  currentZoneId?: Types.ObjectId;

  @Prop({ type: String, trim: true })
  currentSlot?: string;

  @Prop({ type: Date })
  gateInAt?: Date;

  @Prop({ type: Date })
  parkedAt?: Date;

  /** Whole-vehicle weight captured at park / vehicle detail (KGS) */
  @Prop({ type: Number, min: 0 })
  grossWeightKg?: number;

  @Prop({ type: Date })
  dismantlingStartedAt?: Date;

  @Prop({ type: Date })
  dismantledAt?: Date;

  @Prop({ type: Date })
  exitedAt?: Date;

  @Prop({ type: Date })
  arrivedAt?: Date;

  @Prop({ type: String, trim: true })
  codNumber?: string;

  @Prop({ type: String, trim: true })
  codDocumentUrl?: string;

  @Prop({ type: String, trim: true })
  codStorageKey?: string;

  @Prop({ type: String, trim: true })
  remarks?: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  createdBy: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  updatedBy?: Types.ObjectId;
}

export type YardVehicleDocument = YardVehicle & Document;
export const YardVehicleSchema = SchemaFactory.createForClass(YardVehicle);
/** Unique only when a purchase vehicle-invoice is linked; auction intake omits this field */
YardVehicleSchema.index(
  { vehicleInvoiceId: 1 },
  {
    unique: true,
    name: 'vehicleInvoiceId_partial_unique',
    partialFilterExpression: {
      vehicleInvoiceId: { $exists: true, $type: 'objectId' },
    },
  },
);
/** Unique only when linked to an auction vehicle; lead intake has no auctionVehicleId */
YardVehicleSchema.index(
  { organizationId: 1, auctionVehicleId: 1 },
  {
    unique: true,
    name: 'organizationId_auctionVehicleId_partial_unique',
    partialFilterExpression: {
      auctionVehicleId: { $exists: true, $type: 'objectId' },
    },
  },
);
YardVehicleSchema.index({ organizationId: 1, currentStatus: 1 });
YardVehicleSchema.index({ organizationId: 1, registrationNumber: 1 });
/** Unique only when linked to a lead; auction intake has no leadId */
YardVehicleSchema.index(
  { organizationId: 1, leadId: 1 },
  {
    unique: true,
    name: 'organizationId_leadId_partial_unique',
    partialFilterExpression: {
      leadId: { $exists: true, $type: 'objectId' },
    },
  },
);
