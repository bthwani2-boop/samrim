import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerNativeDshOrigin } from "../access/owner-configuration";
import { createNativeCheckoutReview } from "./checkout-review-read";

export const readCheckoutReview = createNativeCheckoutReview(customerNativeDshOrigin, withVerifiedNativeCustomerRead);
