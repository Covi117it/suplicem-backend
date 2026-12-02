import { ProductRepository } from "../../../domain/repositories/ProductRepository";
import { OrderPricingService } from "../../../domain/services/OrderPricingService";
import { TonnageCalculatorService } from "../../../domain/services/TonnageCalculatorService";

export interface QuoteItemInput {
  productId: string;
  quantity: number;
}

export interface QuotedItemResult {
  productId: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  baseSubtotal: number;
  subtotal: number;
  discount: number;
  tons: number;
}

export interface QuoteOrderResult {
  items: QuotedItemResult[];
  baseTotal: number;
  totalAmount: number;
  totalDiscount: number;
  totalTons: number;
}

export class QuoteOrderUseCase {
  constructor(
    private productRepo: ProductRepository,
    private pricingService: OrderPricingService = new OrderPricingService(),
    private tonnageCalculator: TonnageCalculatorService = new TonnageCalculatorService()
  ) {}

  async execute(
    items: QuoteItemInput[],
    authUser?: { uid: string; userType: string }
  ): Promise<QuoteOrderResult> {
    if (!authUser) {
      throw new Error("Acceso denegado: usuario no autenticado.");
    }

    const isAssisted = authUser.userType === "admin" || authUser.userType === "seller";
    const quotedItems: QuotedItemResult[] = [];

    for (const item of items) {
      const product = await this.productRepo.findById(item.productId);
      if (!product) {
        throw new Error(`El producto con ID '${item.productId}' no existe en el catálogo.`);
      }

      const calculated = this.pricingService.validateAndCalculateItem(
        product,
        item.quantity,
        isAssisted
      );
      const baseSubtotal = Number((calculated.unitPrice * calculated.quantity).toFixed(2));
      const discount = Math.max(0, Number((baseSubtotal - calculated.subtotal).toFixed(2)));
      const tons = this.tonnageCalculator.calculateItemTons({
        name: calculated.name,
        unit: calculated.unit,
        quantity: calculated.quantity,
        weightKg: calculated.weightKg,
      });

      quotedItems.push({
        productId: calculated.productId,
        name: calculated.name || product.name,
        unit: calculated.unit || product.unit,
        quantity: calculated.quantity,
        unitPrice: calculated.unitPrice,
        baseSubtotal,
        subtotal: calculated.subtotal,
        discount,
        tons,
      });
    }

    const baseTotal = Number(quotedItems.reduce((s, i) => s + i.baseSubtotal, 0).toFixed(2));
    const totalAmount = Number(quotedItems.reduce((s, i) => s + i.subtotal, 0).toFixed(2));
    const totalDiscount = Math.max(0, Number((baseTotal - totalAmount).toFixed(2)));
    const totalTons = Number(quotedItems.reduce((s, i) => s + i.tons, 0).toFixed(2));

    return { items: quotedItems, baseTotal, totalAmount, totalDiscount, totalTons };
  }
}