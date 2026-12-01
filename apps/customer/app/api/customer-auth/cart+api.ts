import { handleCartOwner } from "../../../src/features/cart/cart-owner-read-write.ts";

export function GET(request: Request) { return handleCartOwner(request, "GET"); }
export function PUT(request: Request) { return handleCartOwner(request, "PUT"); }
