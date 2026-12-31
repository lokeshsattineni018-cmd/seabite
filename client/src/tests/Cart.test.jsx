import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import CartSidebar from '../components/layout/CartSidebar';
import { CartContext } from '../context/CartContext';
import { AuthContext } from '../context/AuthContext';
import { ThemeContext } from '../context/ThemeContext';
import { BrowserRouter } from 'react-router-dom';

vi.mock('axios', () => ({
    default: {
        get: vi.fn().mockResolvedValue({ data: [] }),
        post: vi.fn().mockResolvedValue({ data: {} }),
    },
}));

const mockAuthContext = {
    user: null,
    status: 'unauthenticated',
    setUser: vi.fn(),
    refreshMe: vi.fn(),
};

// Mock Framer Motion to avoid animation issues in test
vi.mock('framer-motion', () => {
    const motion = new Proxy(
        {},
        {
            get: (target, prop) => {
                return ({ children, style, ...props }) => {
                    const Tag = prop;
                    return <Tag style={style} {...props}>{children}</Tag>;
                };
            },
        }
    );
    return {
        motion,
        AnimatePresence: ({ children }) => <>{children}</>,
    };
});

describe('CartSidebar UI', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        axios.get.mockResolvedValue({ data: [] });
    });

    it('renders "empty cart" message when no items', () => {
        const mockContext = {
            cartCount: 0,
            refreshCartCount: vi.fn(),
            cartItems: [],
            subtotal: "0.00",
            storeSettings: { freeDeliveryThreshold: 1000 },
            isCartOpen: true,
            setIsCartOpen: vi.fn(),
            addToCart: vi.fn(),
            removeFromCart: vi.fn(),
        };

        render(
            <ThemeContext.Provider value={{ isDarkMode: false }}>
                <AuthContext.Provider value={mockAuthContext}>
                    <CartContext.Provider value={mockContext}>
                        <BrowserRouter>
                            <CartSidebar onClose={vi.fn()} />
                        </BrowserRouter>
                    </CartContext.Provider>
                </AuthContext.Provider>
            </ThemeContext.Provider>
        );

        expect(screen.getByText(/Your cart is empty/i)).toBeInTheDocument();
    });

    it('renders items and subtotal', () => {
        const mockContext = {
            cartCount: 2,
            refreshCartCount: vi.fn(),
            cartItems: [
                { _id: '1', name: 'Fresh Tuna', price: 200, qty: 2, image: '/tuna.jpg', selectedCut: 'Fillet', orderedWeightGrams: 500 }
            ],
            subtotal: "400.00",
            storeSettings: { freeDeliveryThreshold: 1000 },
            isCartOpen: true,
            setIsCartOpen: vi.fn(),
            addToCart: vi.fn(),
            removeFromCart: vi.fn(),
        };

        render(
            <ThemeContext.Provider value={{ isDarkMode: false }}>
                <AuthContext.Provider value={mockAuthContext}>
                    <CartContext.Provider value={mockContext}>
                        <BrowserRouter>
                            <CartSidebar onClose={vi.fn()} />
                        </BrowserRouter>
                    </CartContext.Provider>
                </AuthContext.Provider>
            </ThemeContext.Provider>
        );

        expect(screen.getByText('Fresh Tuna')).toBeInTheDocument();
        expect(screen.getAllByText('₹400')[0]).toBeInTheDocument();
    });
});
