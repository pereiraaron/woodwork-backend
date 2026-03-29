import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { OrdersService } from './orders.service';
import { Order, OrderStatus } from './order.schema';
import { Cart } from '../cart/cart.schema';
import { Product } from '../products/product.schema';
import { PaymentsService } from '../payments/payments.service';

const ORDER_ID = new Types.ObjectId().toString();
const USER_ID = 'user1';
const STRIPE_SESSION_ID = 'cs_test_abc123';

const mockProducts = [
  {
    id: 'prod1',
    name: 'Chair',
    price: 12000,
    image: 'chair.jpg',
    stock: 10,
    colors: ['blue'],
  },
];

const mockCartItems = [
  {
    productId: 'prod1',
    name: 'Chair',
    price: 9999, // stale price in cart
    image: 'chair.jpg',
    quantity: 2,
    color: 'blue',
  },
];

const mockStripe = {
  checkout: {
    sessions: {
      create: jest
        .fn()
        .mockResolvedValue({ url: 'https://checkout.stripe.com/test' }),
    },
  },
  webhooks: {
    constructEvent: jest.fn(),
  },
};

jest.mock('stripe', () => jest.fn().mockImplementation(() => mockStripe));

describe('Checkout → Webhook flow', () => {
  let ordersService: OrdersService;
  let paymentsService: PaymentsService;

  // Shared in-memory state so both services see the same data
  let createdOrder: {
    _id: string;
    userId: string;
    items: typeof mockCartItems;
    lineItems: { name: string; amount: number }[];
    total: number;
    status: OrderStatus;
    stripeSessionId: string | null;
  };

  const mockOrderModel = {
    create: jest.fn(),
    findById: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    updateMany: jest.fn().mockResolvedValue(undefined),
  };

  const mockCartModel = {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
  };

  const mockProductModel = {
    find: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        PaymentsService,
        { provide: getModelToken(Order.name), useValue: mockOrderModel },
        { provide: getModelToken(Cart.name), useValue: mockCartModel },
        { provide: getModelToken(Product.name), useValue: mockProductModel },
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: () => 'test-value',
            get: () => 'http://localhost:3000',
          },
        },
      ],
    }).compile();

    ordersService = module.get(OrdersService);
    paymentsService = module.get(PaymentsService);
    jest.clearAllMocks();
  });

  it('should create order at checkout, then confirm and clear cart on webhook', async () => {
    // --- Setup: cart has items, product exists with current price ---
    mockCartModel.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ items: mockCartItems }),
    });
    mockProductModel.find.mockReturnValue({
      lean: jest.fn().mockResolvedValue(mockProducts),
    });

    mockOrderModel.create.mockImplementation(
      (
        data: Omit<typeof createdOrder, '_id' | 'status' | 'stripeSessionId'>,
      ) => {
        createdOrder = {
          _id: ORDER_ID,
          ...data,
          status: OrderStatus.Pending,
          stripeSessionId: null,
        };
        return { _id: ORDER_ID, toObject: () => createdOrder };
      },
    );

    // --- Step 1: Checkout ---
    const { order, checkoutUrl } = await ordersService.checkout(USER_ID);

    expect(checkoutUrl).toBe('https://checkout.stripe.com/test');
    expect(order.status).toBe(OrderStatus.Pending);
    // Should use current product price (12000), not stale cart price (9999)
    expect(createdOrder.items[0].price).toBe(12000);
    expect(createdOrder.total).toBe(24000); // 12000 * 2

    // Verify Stripe session was created with correct metadata
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { orderId: ORDER_ID, userId: USER_ID },
      }),
    );

    // --- Step 2: Webhook confirms payment ---
    mockStripe.webhooks.constructEvent.mockReturnValue({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: STRIPE_SESSION_ID,
          metadata: { orderId: ORDER_ID, userId: USER_ID },
        },
      },
    });

    mockOrderModel.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        userId: USER_ID,
        stripeSessionId: null,
      }),
    });

    // Atomic confirm succeeds (order still pending)
    mockOrderModel.findOneAndUpdate.mockResolvedValue({ _id: ORDER_ID });
    mockCartModel.findOneAndUpdate.mockResolvedValue(undefined);

    await paymentsService.handleWebhook(Buffer.from('body'), 'sig_test');

    // Order was confirmed atomically
    expect(mockOrderModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: ORDER_ID, status: OrderStatus.Pending },
      { status: OrderStatus.Confirmed, stripeSessionId: STRIPE_SESSION_ID },
      { new: true },
    );

    // Cart was cleared
    expect(mockCartModel.findOneAndUpdate).toHaveBeenCalledWith(
      { userId: USER_ID },
      { $set: { items: [] } },
    );
  });

  it('should not clear cart if order was already cancelled before webhook', async () => {
    mockStripe.webhooks.constructEvent.mockReturnValue({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: STRIPE_SESSION_ID,
          metadata: { orderId: ORDER_ID, userId: USER_ID },
        },
      },
    });

    mockOrderModel.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        userId: USER_ID,
        stripeSessionId: null,
      }),
    });

    // Atomic confirm fails — order was cancelled between checkout and webhook
    mockOrderModel.findOneAndUpdate.mockResolvedValue(null);

    await paymentsService.handleWebhook(Buffer.from('body'), 'sig_test');

    // Cart should NOT be cleared
    expect(mockCartModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('should not double-confirm if webhook fires twice', async () => {
    mockStripe.webhooks.constructEvent.mockReturnValue({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: STRIPE_SESSION_ID,
          metadata: { orderId: ORDER_ID, userId: USER_ID },
        },
      },
    });

    // Order already has stripeSessionId from first webhook
    mockOrderModel.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        userId: USER_ID,
        stripeSessionId: STRIPE_SESSION_ID,
      }),
    });

    await paymentsService.handleWebhook(Buffer.from('body'), 'sig_test');

    // Should bail early — no confirm, no cart clear
    expect(mockOrderModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockCartModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
