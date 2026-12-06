import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeCheckoutReview } from "./checkout-review-read";

export const readCheckoutReview = createNativeCheckoutReview(customerOwnerConfiguration.nativeDshOrigin, withVerifiedNativeCustomerRead);
