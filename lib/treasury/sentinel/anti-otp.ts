// The Worker and webhook use the same filters before forwarding or storing an alert.
export {
  isOtpAlert,
  matchDroppedAlert,
  matchOtpRule,
  pruneAlertFooters,
  type DroppedAlertReason,
} from "../../../workers/treasury-email-sentinel/src/anti-otp.ts";
