import { handleCustomerAddressOwner } from "../../../src/features/addresses/address-owner-bff.ts";

export const GET = (request: Request) => handleCustomerAddressOwner(request, "GET");
export const PUT = (request: Request) => handleCustomerAddressOwner(request, "PUT");
