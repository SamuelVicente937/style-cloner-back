import { BadGatewayException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import Groq from 'groq-sdk';
import { GroqService } from './groq.service';
import { PaletteEntry } from './groq.types';

interface MockChatRequest {
  model: string;
  messages: { role: string; content: string }[];
  response_format: { type: string };
  temperature?: number;
}

interface MockChatResponse {
  choices: { message: { content: string } }[];
}

const mockCreate = jest.fn<Promise<MockChatResponse>, [MockChatRequest]>();

jest.mock('groq-sdk', () => {
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      chat: { completions: { create: mockCreate } },
    })),
  };
});

const MockedGroq = Groq as unknown as jest.Mock;

function mockCompletion(content: string) {
  return { choices: [{ message: { content } }] };
}

describe('GroqService', () => {
  let service: GroqService;
  let configGet: jest.Mock;

  beforeEach(async () => {
    mockCreate.mockClear();
    MockedGroq.mockClear();
    configGet = jest.fn().mockReturnValue('gsk_test_key');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GroqService,
        { provide: ConfigService, useValue: { get: configGet } },
      ],
    }).compile();

    service = module.get<GroqService>(GroqService);
  });

  it('short-circuits on an empty palette without calling the Groq API', async () => {
    const result = await service.analyze([]);

    expect(result).toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('drops border-only entries before calling Groq while retaining multi-source entries', async () => {
    const palette: PaletteEntry[] = [
      { hex: '#000000', sources: ['border-color'] },
      { hex: '#ffffff', sources: ['background-color', 'border-color'] },
    ];
    const classified = [
      { hex: '#ffffff', role: 'background', variable: '--color-background' },
    ];
    mockCreate.mockResolvedValue(
      mockCompletion(JSON.stringify({ palette: classified })),
    );

    const result = await service.analyze(palette);

    expect(result).toEqual(classified);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const request = mockCreate.mock.calls[0][0];
    const userMessage = request.messages.find((m) => m.role === 'user');
    expect(userMessage?.content).not.toContain('#000000');
    expect(userMessage?.content).toContain('#ffffff');
  });

  it('classifies a retained palette via a single batched json_schema call', async () => {
    const palette: PaletteEntry[] = [
      { hex: '#111111', sources: ['color'] },
      { hex: '#eeeeee', sources: ['background-color'] },
    ];
    const classified = [
      { hex: '#111111', role: 'text', variable: '--color-text' },
      { hex: '#eeeeee', role: 'background', variable: '--color-background' },
    ];
    mockCreate.mockResolvedValue(
      mockCompletion(JSON.stringify({ palette: classified })),
    );

    const result = await service.analyze(palette);

    expect(result).toEqual(classified);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const request = mockCreate.mock.calls[0][0];
    expect(request.model).toBe('openai/gpt-oss-20b');
    expect(request.response_format.type).toBe('json_schema');
  });

  it('falls back to json_object format when the json_schema request fails', async () => {
    const classified = [
      { hex: '#111111', role: 'text', variable: '--color-text' },
    ];
    mockCreate
      .mockRejectedValueOnce(new Error('schema not supported'))
      .mockResolvedValueOnce(
        mockCompletion(JSON.stringify({ palette: classified })),
      );

    const result = await service.analyze([
      { hex: '#111111', sources: ['color'] },
    ]);

    expect(result).toEqual(classified);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    const firstRequest = mockCreate.mock.calls[0][0];
    const secondRequest = mockCreate.mock.calls[1][0];
    expect(firstRequest.response_format.type).toBe('json_schema');
    expect(secondRequest.response_format.type).toBe('json_object');
  });

  it('requests deterministic output with temperature 0', async () => {
    mockCreate.mockResolvedValue(
      mockCompletion(
        JSON.stringify({
          palette: [{ hex: '#111111', role: 'text', variable: '--color-text' }],
        }),
      ),
    );

    await service.analyze([{ hex: '#111111', sources: ['color'] }]);

    expect(mockCreate.mock.calls[0][0].temperature).toBe(0);
  });

  it('retries the whole classification when a response cannot be parsed', async () => {
    const classified = [
      { hex: '#111111', role: 'text', variable: '--color-text' },
    ];
    mockCreate
      .mockResolvedValueOnce(mockCompletion('not valid json'))
      .mockResolvedValueOnce(
        mockCompletion(JSON.stringify({ palette: classified })),
      );

    const result = await service.analyze([
      { hex: '#111111', sources: ['color'] },
    ]);

    expect(result).toEqual(classified);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: 'a hex that was not in the submitted palette',
      palette: [{ hex: '#abcdef', role: 'text', variable: '--color-text' }],
    },
    {
      label: 'duplicate variable names',
      palette: [
        { hex: '#111111', role: 'text', variable: '--color-text' },
        { hex: '#eeeeee', role: 'background', variable: '--color-text' },
      ],
    },
    {
      label: 'the same hex classified twice',
      palette: [
        { hex: '#111111', role: 'text', variable: '--color-text' },
        { hex: '#111111', role: 'border', variable: '--color-border' },
      ],
    },
    {
      label: 'an invalid CSS custom property name',
      palette: [{ hex: '#111111', role: 'text', variable: 'color text' }],
    },
  ])('retries when Groq returns $label', async ({ palette }) => {
    const classified = [
      { hex: '#111111', role: 'text', variable: '--color-text' },
      { hex: '#eeeeee', role: 'background', variable: '--color-background' },
    ];
    mockCreate
      .mockResolvedValueOnce(mockCompletion(JSON.stringify({ palette })))
      .mockResolvedValueOnce(
        mockCompletion(JSON.stringify({ palette: classified })),
      );

    const result = await service.analyze([
      { hex: '#111111', sources: ['color'] },
      { hex: '#eeeeee', sources: ['background-color'] },
    ]);

    expect(result).toEqual(classified);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('normalizes hex casing to the submitted palette values', async () => {
    mockCreate.mockResolvedValue(
      mockCompletion(
        JSON.stringify({
          palette: [{ hex: '#AABBCC', role: 'text', variable: '--color-text' }],
        }),
      ),
    );

    const result = await service.analyze([
      { hex: '#aabbcc', sources: ['color'] },
    ]);

    expect(result).toEqual([
      { hex: '#aabbcc', role: 'text', variable: '--color-text' },
    ]);
  });

  it('fails with a clear 502 after three attempts with unusable responses', async () => {
    mockCreate.mockResolvedValue(
      mockCompletion(JSON.stringify({ palette: [{ hex: '#111111' }] })),
    );

    const error = await service
      .analyze([{ hex: '#111111', sources: ['color'] }])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as BadGatewayException).getStatus()).toBe(502);
    expect((error as BadGatewayException).message).toBe(
      'The color classifier is temporarily unavailable. Try again in a moment.',
    );
    expect(mockCreate).toHaveBeenCalledTimes(3);
  });

  it('fails with the same 502 when every Groq request fails in both formats', async () => {
    mockCreate.mockRejectedValue(new Error('network down'));

    await expect(
      service.analyze([{ hex: '#111111', sources: ['color'] }]),
    ).rejects.toThrow(
      new BadGatewayException(
        'The color classifier is temporarily unavailable. Try again in a moment.',
      ),
    );
    expect(mockCreate).toHaveBeenCalledTimes(6);
  });
});
