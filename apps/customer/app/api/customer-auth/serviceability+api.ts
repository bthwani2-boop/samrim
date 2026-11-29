import { handleCustomerAddressOwner } from "../../../src/features/addresses/address-owner-bff.ts";

export const GET = (request: Request) => handleCustomerAddressOwner(request, "SERVICEABILITY");
