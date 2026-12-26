export class WebDAVError extends Error {
  constructor(public readonly code: LX.WebDAV.ErrorCode, public readonly sections?: LX.WebDAV.Item[], public readonly statusCode?: number, public readonly cause?: unknown, public readonly uncertainWrite = false) {
    super(code)
  }
}
