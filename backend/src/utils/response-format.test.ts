import {
  isResponseFormatRejection,
  isResponseFormatRejectionError,
  responseFormatErrorDetail,
} from './response-format';
import { isContentSafetyVerdict } from './content-safety-verdict';

describe('response-format rejection classifier', () => {
  it('matches OpenAI / DeepSeek / serde 400 and 422 structured-output rejections', () => {
    expect(isResponseFormatRejection('This response_format type is unavailable now')).toBe(true);
    expect(isResponseFormatRejection('unknown variant `json_schema`, expected `text` or `json_object`')).toBe(true);
    expect(isResponseFormatRejection('response_format is not supported by this model')).toBe(true);
    expect(isResponseFormatRejection('Extra inputs are not permitted: json_schema')).toBe(true);

    expect(
      isResponseFormatRejectionError({
        response: { status: 422, data: { error: { message: 'json_schema is unsupported on this server' } } },
      }),
    ).toBe(true);
    expect(
      isResponseFormatRejectionError({
        response: { status: 400, data: { message: 'This response_format type is unavailable now' } },
      }),
    ).toBe(true);
  });

  it('rejects non-400/422 statuses and opposite complaints ("is required")', () => {
    expect(isResponseFormatRejection('response_format field is required')).toBe(false);
    expect(
      isResponseFormatRejectionError({
        response: { status: 500, data: { error: { message: 'response_format is unsupported' } } },
      }),
    ).toBe(false);
    expect(
      isResponseFormatRejectionError({
        response: { status: 429, data: { error: { message: 'response_format rate limit' } } },
      }),
    ).toBe(false);
  });

  it('never classifies a content-safety refusal as a response_format rejection', () => {
    const safetyErr = {
      response: {
        status: 400,
        data: {
          error: {
            code: 'content_filter',
            message: 'The response was filtered due to the prompt triggering content management policy (response_format unsupported).',
          },
        },
      },
    };
    expect(isContentSafetyVerdict(responseFormatErrorDetail(safetyErr), JSON.stringify(safetyErr.response.data))).toBe(true);
    expect(isResponseFormatRejectionError(safetyErr)).toBe(false);
  });
});
