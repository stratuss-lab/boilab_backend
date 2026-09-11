import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GetAppConfigQueryDto } from './get-app-config-query.dto';

async function validateQuery(
  input: Record<string, unknown>,
) {
  const dto = plainToInstance(
    GetAppConfigQueryDto,
    input,
  );

  const errors = await validate(dto);

  return {
    dto,
    errors,
  };
}

describe('GetAppConfigQueryDto', () => {
  it('accepts an empty query', async () => {
    const { errors } = await validateQuery({});

    expect(errors).toHaveLength(0);
  });

  it('normalizes platform and trims query values', async () => {
    const { dto, errors } = await validateQuery({
      platform: ' android ',
      appVersion: ' 1.0.0 ',
      locale: ' bn-BD ',
    });

    expect(errors).toHaveLength(0);

    expect(dto).toEqual(
      expect.objectContaining({
        platform: 'ANDROID',
        appVersion: '1.0.0',
        locale: 'bn-BD',
      }),
    );
  });

  it.each([
    '1',
    '1.0',
    '1.0.0',
    '1.0.0.0',
    '1.0.0-beta.1',
    '1.0.0-beta.1+42',
  ])(
    'accepts supported client version %s',
    async (appVersion) => {
      const { errors } = await validateQuery({
        appVersion,
      });

      expect(errors).toHaveLength(0);
    },
  );

  it.each([
    'hello',
    'v1.0.0',
    '1..0',
    '1.0@',
  ])(
    'rejects malformed client version %s',
    async (appVersion) => {
      const { errors } = await validateQuery({
        appVersion,
      });

      expect(errors).not.toHaveLength(0);

      expect(
        errors.some(
          (error) =>
            error.property === 'appVersion',
        ),
      ).toBe(true);
    },
  );

  it('rejects unsupported platforms', async () => {
    const { errors } = await validateQuery({
      platform: 'playstation',
    });

    expect(errors).not.toHaveLength(0);

    expect(
      errors.some(
        (error) =>
          error.property === 'platform',
      ),
    ).toBe(true);
  });
});