export type StockStatus = 'in_stock' | 'low_stock' | 'out_of_stock';

export type ActionResult<T = void> =
  | {
      ok: true;
      data: T;
    }
  | {
      ok: false;
      error: {
        code: string;
        messageKey: string;
      };
    };
