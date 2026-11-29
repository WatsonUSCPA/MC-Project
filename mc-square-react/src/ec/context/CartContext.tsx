import React, { createContext, useContext, useReducer, ReactNode } from 'react';
import { FABRIC_MAX_STEPS, itemLineTotal, type FabricUnit } from '../fabricLength';

// 商品型定義
// 生地の quantity は 50cm 単位の個数（1=50cm, 2=1m, 3=1m50cm…）。unit が '50cm' でそれを示す。
interface CartItem {
  managementNumber: string;
  name: string;
  price: string;
  imageUrl?: string;
  description?: string;
  quantity: number;
  productType?: 'fabric' | 'kit' | 'clover';
  unit?: FabricUnit;
}

// カートの状態型定義
interface CartState {
  items: CartItem[];
}

// アクション型定義
type CartAction =
  | { type: 'ADD_ITEM'; payload: CartItem }
  | { type: 'REMOVE_ITEM'; payload: string }
  | { type: 'UPDATE_QUANTITY'; payload: { managementNumber: string; quantity: number } }
  | { type: 'UPDATE_KIT_PRICE'; payload: { managementNumber: string; name: string; price: string } }
  | { type: 'CLEAR_CART' };

// 初期状態
const migrateCartItems = (items: CartItem[]): CartItem[] => {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    // PR #67 以前のカート: 生地の quantity は 1m 単位。50cm 単位に換算する
    if (item.productType === 'fabric' && item.unit !== '50cm') {
      const q = Math.max(1, Number(item.quantity) || 1);
      return { ...item, quantity: Math.min(FABRIC_MAX_STEPS, q * 2), unit: '50cm' };
    }
    return item;
  });
};

const getInitialState = (): CartState => {
  try {
    const savedCart = localStorage.getItem('mcSquareCart');
    if (savedCart) {
      return { items: migrateCartItems(JSON.parse(savedCart)) };
    }
  } catch (error) {
    console.error('Failed to load cart from localStorage:', error);
  }
  return { items: [] };
};

const initialState: CartState = getInitialState();

// カートのリデューサー
const cartReducer = (state: CartState, action: CartAction): CartState => {
  let newState: CartState;
  
  switch (action.type) {
    case 'ADD_ITEM': {
      let payload = action.payload;
      // 生地で unit 未指定の場合は旧カート互換（quantity は 1m 単位）として 50cm 単位に換算
      if (payload.productType === 'fabric' && payload.unit !== '50cm') {
        payload = { ...payload, quantity: Math.max(1, (Number(payload.quantity) || 1) * 2), unit: '50cm' };
      }

      const existingItem = state.items.find(item => item.managementNumber === payload.managementNumber);
      
      if (existingItem) {
        // キットタイプの場合は追加を許可しない（1個のみ）
        if (payload.productType === 'kit') {
          console.log('キットは1個しか購入できません');
          return state; // 既存の状態をそのまま返す
        }
        
        // 布などの他の商品の場合は数量を更新
        newState = {
          ...state,
          items: state.items.map(item =>
            item.managementNumber === payload.managementNumber
              ? { ...item, quantity: item.productType === 'fabric' ? Math.min(FABRIC_MAX_STEPS, item.quantity + payload.quantity) : item.quantity + payload.quantity, unit: payload.unit ?? item.unit }
              : item
          )
        };
      } else {
        // 新しい商品を追加
        newState = {
          ...state,
          items: [...state.items, payload]
        };
      }
      break;
    }
    
    case 'REMOVE_ITEM': {
      newState = {
        ...state,
        items: state.items.filter(item => item.managementNumber !== action.payload)
      };
      break;
    }
    
    case 'UPDATE_QUANTITY': {
      const targetItem = state.items.find(item => item.managementNumber === action.payload.managementNumber);
      
      // キットタイプの商品は数量を1に固定
      if (targetItem && targetItem.productType === 'kit') {
        newState = {
          ...state,
          items: state.items.map(item =>
            item.managementNumber === action.payload.managementNumber
              ? { ...item, quantity: 1 }
              : item
          )
        };
      } else {
        // 生地は 50cm 単位（最小1=50cm、最大 FABRIC_MAX_STEPS）
        const nextQty = targetItem && targetItem.productType === 'fabric'
          ? Math.min(FABRIC_MAX_STEPS, Math.max(1, action.payload.quantity))
          : action.payload.quantity;
        newState = {
          ...state,
          items: state.items.map(item =>
            item.managementNumber === action.payload.managementNumber
              ? { ...item, quantity: nextQty }
              : item
          )
        };
      }
      break;
    }
    
    case 'UPDATE_KIT_PRICE': {
      newState = {
        ...state,
        items: state.items.map(item =>
          item.managementNumber === action.payload.managementNumber
            ? { ...item, name: action.payload.name, price: action.payload.price }
            : item
        )
      };
      break;
    }
    
    case 'CLEAR_CART': {
      newState = {
        ...state,
        items: []
      };
      break;
    }
    
    default:
      return state;
  }
  
  // localStorageに保存
  try {
    localStorage.setItem('mcSquareCart', JSON.stringify(newState.items));
  } catch (error) {
    console.error('Failed to save cart to localStorage:', error);
  }
  
  return newState;
};

// コンテキスト型定義
interface CartContextType {
  cart: CartItem[];
  addToCart: (item: CartItem) => void;
  removeFromCart: (managementNumber: string) => void;
  updateQuantity: (managementNumber: string, quantity: number) => void;
  updateKitPrice: (managementNumber: string, name: string, price: string) => void;
  clearCart: () => void;
  getTotalItems: () => number;
  getTotalPrice: () => number;
  isCartEmpty: () => boolean;
  canProceedToCheckout: () => boolean;
}

// コンテキスト作成
const CartContext = createContext<CartContextType | undefined>(undefined);

// プロバイダーコンポーネント
interface CartProviderProps {
  children: ReactNode;
}

export const CartProvider: React.FC<CartProviderProps> = ({ children }) => {
  const [state, dispatch] = useReducer(cartReducer, initialState);

  const addToCart = (item: CartItem) => {
    dispatch({ type: 'ADD_ITEM', payload: item });
  };

  const removeFromCart = (managementNumber: string) => {
    dispatch({ type: 'REMOVE_ITEM', payload: managementNumber });
  };

  const updateQuantity = (managementNumber: string, quantity: number) => {
    dispatch({ type: 'UPDATE_QUANTITY', payload: { managementNumber, quantity } });
  };

  const updateKitPrice = (managementNumber: string, name: string, price: string) => {
    dispatch({ type: 'UPDATE_KIT_PRICE', payload: { managementNumber, name, price } });
  };

  const clearCart = () => {
    dispatch({ type: 'CLEAR_CART' });
  };

  const getTotalItems = () => {
    // 生地は長さに関係なく1点として数える（バッジ・「商品数」用）
    return state.items.reduce((total, item) => total + (item.productType === 'fabric' ? 1 : item.quantity), 0);
  };

  const getTotalPrice = () => {
    return state.items.reduce((total, item) => total + itemLineTotal(item), 0);
  };

  const isCartEmpty = () => {
    return state.items.length === 0;
  };

  const canProceedToCheckout = () => {
    const totalPrice = getTotalPrice();
    return totalPrice > 0; // 合計が0円より大きい場合のみ購入可能
  };

  const value: CartContextType = {
    cart: state.items,
    addToCart,
    removeFromCart,
    updateQuantity,
    updateKitPrice,
    clearCart,
    getTotalItems,
    getTotalPrice,
    isCartEmpty,
    canProceedToCheckout
  };

  return (
    <CartContext.Provider value={value}>
      {children}
    </CartContext.Provider>
  );
};

// カスタムフック
export const useCart = (): CartContextType => {
  const context = useContext(CartContext);
  if (context === undefined) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return context;
}; 