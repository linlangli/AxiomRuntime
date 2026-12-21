// Some gateways report an unimplemented Responses adapter as HTTP 500.
// Only this explicit pre-dispatch failure is safe to replay through Chat.
export function isUnimplementedResponsesConversion(status: number, bodyText: string): boolean {
  if (status !== 500) return false;
  try {
    const error = JSON.parse(bodyText)?.error;
    return error?.code === "convert_request_failed"
      && typeof error.message === "string"
      && /^not implemented(?:\s*\(request id:[^)]+\))?$/i.test(error.message.trim());
  } catch {
    return false;
  }
}
