/**
 * Unit tests for classifier.ts - Claude AI task classification with Structured Outputs
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  TaskClassifier,
  loadLabels,
  initClassifier,
  getClassifier,
  resetClassifier,
} from '../src/classifier.js';
import {
  createMockConfig,
  cleanupTempFiles,
  createMockLabels,
  createNetworkError,
  type MockLogger,
} from './test-utils.js';
import { type Config, type ClassificationRequest, asTaskId } from '../src/types.js';

// Create hoisted mocks that can be accessed inside vi.mock factories
const { mockReadFile, mockBetaMessagesCreate, mockAnthropicClient } = vi.hoisted(() => {
  const mockBetaMessagesCreate = vi.fn();
  return {
    mockReadFile: vi.fn(),
    mockBetaMessagesCreate,
    mockAnthropicClient: {
      beta: {
        messages: {
          create: mockBetaMessagesCreate,
        },
      },
    },
  };
});

vi.mock('@anthropic-ai/sdk', () => {
  return {
    default: vi.fn().mockImplementation(() => mockAnthropicClient),
  };
});

// Mock fs/promises
vi.mock('fs', () => ({
  promises: {
    readFile: mockReadFile,
  },
}));

// Mock logger
vi.mock('../src/logger.js', () => ({
  getLogger: vi.fn().mockReturnValue({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

describe('classifier.ts - Claude AI Classification', () => {
  let config: Config;
  let tempFiles: string[] = [];
  let mockLogger: MockLogger;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetClassifier();
    tempFiles = [];

    // Get the mocked logger instance
    const { getLogger } = await import('../src/logger.js');
    mockLogger = vi.mocked(getLogger)() as unknown as MockLogger;

    config = createMockConfig({
      anthropicApiKey: 'test-anthropic-key',
      anthropicModel: 'claude-haiku-4-5-20251001',
      maxLabelsPerTask: 3,
    });
  });

  afterEach(() => {
    cleanupTempFiles(tempFiles);
    resetClassifier();
  });

  describe('loadLabels()', () => {
    it('should load and return label names from valid JSON file', async () => {
      const mockLabels = createMockLabels();
      const labelsConfig = { labels: mockLabels };

      mockReadFile.mockResolvedValue(JSON.stringify(labelsConfig));

      const result = await loadLabels('/path/to/labels.json');

      expect(mockReadFile).toHaveBeenCalledWith('/path/to/labels.json', 'utf-8');
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(['productivity', 'work', 'personal', 'health', 'finance']);
      }
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Loaded 5 labels from /path/to/labels.json'
      );
    });

    it('should handle empty labels array', async () => {
      const labelsConfig = { labels: [] };

      mockReadFile.mockResolvedValue(JSON.stringify(labelsConfig));

      const result = await loadLabels('/path/to/labels.json');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual([]);
      }
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Loaded 0 labels from /path/to/labels.json'
      );
    });

    it('should return error for invalid JSON', async () => {
      mockReadFile.mockResolvedValue('invalid json {');

      const result = await loadLabels('/path/to/invalid.json');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Failed to load labels');
      }
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to load labels',
        expect.any(Error),
        { labelsPath: '/path/to/invalid.json' }
      );
    });

    it('should return error for missing labels property', async () => {
      const invalidConfig = { notLabels: [] };

      mockReadFile.mockResolvedValue(JSON.stringify(invalidConfig));

      const result = await loadLabels('/path/to/labels.json');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Invalid labels file');
      }
    });

    it('should return error for non-array labels property', async () => {
      const invalidConfig = { labels: 'not-an-array' };

      mockReadFile.mockResolvedValue(JSON.stringify(invalidConfig));

      const result = await loadLabels('/path/to/labels.json');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Invalid labels file');
      }
    });

    it('should handle file read errors', async () => {
      const readError = new Error('File not found');
      mockReadFile.mockRejectedValue(readError);

      const result = await loadLabels('/nonexistent/path.json');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('File not found');
      }
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to load labels',
        readError,
        { labelsPath: '/nonexistent/path.json' }
      );
    });
  });

  describe('TaskClassifier Class', () => {
    let classifier: TaskClassifier;

    beforeEach(async () => {
      // Mock successful label loading
      const mockLabels = createMockLabels();
      mockReadFile.mockResolvedValue(
        JSON.stringify({ labels: mockLabels })
      );

      classifier = new TaskClassifier(config);
      await classifier.initialize();
    });

    describe('Constructor', () => {
      it('should initialize with config and load labels on initialize()', async () => {
        // Reset and create fresh classifier
        const newClassifier = new TaskClassifier(config);
        mockReadFile.mockClear();
        
        await newClassifier.initialize();
        
        expect(mockReadFile).toHaveBeenCalledWith(config.labelsPath, 'utf-8');

        const anthropicModule = await import('@anthropic-ai/sdk');
        const mockAnthropic = vi.mocked(anthropicModule.default);
        expect(mockAnthropic).toHaveBeenCalledWith({
          apiKey: 'test-anthropic-key',
        });
      });
    });

    describe('getAvailableLabels()', () => {
      it('should return copy of available labels', () => {
        const labels1 = classifier.getAvailableLabels();
        const labels2 = classifier.getAvailableLabels();

        expect(labels1).toEqual(['productivity', 'work', 'personal', 'health', 'finance']);
        // Both should reference the same readonly array
        expect(labels1).toEqual(labels2);
      });
    });

    describe('reloadLabels()', () => {
      it('should reload labels from file', async () => {
        const newLabels = [
          { name: 'new-label-1', color: 'red' },
          { name: 'new-label-2', color: 'blue' },
        ];

        mockReadFile.mockResolvedValue(
          JSON.stringify({ labels: newLabels })
        );

        await classifier.reloadLabels();

        expect(classifier.getAvailableLabels()).toEqual(['new-label-1', 'new-label-2']);
      });

      it('should handle reload errors gracefully', async () => {
        mockReadFile.mockRejectedValue(new Error('File access denied'));

        const result = await classifier.reloadLabels();

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('File access denied');
        }
      });
    });

    describe('classifyTask()', () => {
      let classificationRequest: ClassificationRequest;

      beforeEach(() => {
        classificationRequest = {
          taskId: asTaskId('task-123'),
          content: 'Complete project documentation',
          description: 'Write comprehensive docs for the new API',
          availableLabels: ['productivity', 'work', 'documentation'],
        };
      });

      it('should successfully classify task and return labels', async () => {
        const mockResponse = {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: '{"labels": ["productivity", "work"]}',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        expect(mockBetaMessagesCreate).toHaveBeenCalledWith({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 16000,
          betas: ['structured-outputs-2025-11-13'],
          system: expect.stringContaining('task classification assistant'),
          messages: [
            {
              role: 'user',
              content: expect.stringContaining('Complete project documentation'),
            },
          ],
          output_format: {
            type: 'json_schema',
            schema: expect.objectContaining({
              type: 'object',
              properties: expect.objectContaining({
                labels: expect.objectContaining({
                  type: 'array',
                  items: expect.objectContaining({
                    type: 'string',
                    enum: ['productivity', 'work', 'documentation'],
                  }),
                  minItems: 1,
                }),
              }),
            }),
          },
        });

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toEqual({
            taskId: 'task-123',
            labels: ['productivity', 'work'],
            rawResponse: '{"labels": ["productivity", "work"]}',
          });
        }

        expect(mockLogger.debug).toHaveBeenCalledWith(
          'Classifying task',
          { taskId: 'task-123', content: 'Complete project documentation' }
        );

        expect(mockLogger.debug).toHaveBeenCalledWith(
          'Classification result',
          {
            taskId: 'task-123',
            labels: ['productivity', 'work'],
          }
        );
      });

      it('should use default labels when availableLabels is empty', async () => {
        const requestWithEmptyLabels: ClassificationRequest = {
          ...classificationRequest,
          availableLabels: [],
        };

        const mockResponse = {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        await classifier.classifyTask(requestWithEmptyLabels);

        // Should use all available labels from classifier
        const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
        expect(callArgs.messages[0].content).toContain('productivity');
        expect(callArgs.messages[0].content).toContain('work');
        expect(callArgs.messages[0].content).toContain('personal');
        // Schema should include all default labels
        expect(callArgs.output_format.schema.properties.labels.items.enum).toContain('productivity');
        expect(callArgs.output_format.schema.properties.labels.items.enum).toContain('work');
      });

      it('should handle empty task description', async () => {
        const requestWithEmptyDesc: ClassificationRequest = {
          ...classificationRequest,
          description: '',
        };

        const mockResponse = {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"labels": ["work"]}' }],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        await classifier.classifyTask(requestWithEmptyDesc);

        const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
        expect(callArgs.messages[0].content).toContain('Complete project documentation');
        expect(callArgs.messages[0].content).not.toContain('Description:');
      });

      it('should limit labels to maxLabelsPerTask', async () => {
        const mockResponse = {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: '{"labels": ["productivity", "work", "documentation", "urgent", "project"]}',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        // Should be limited to 3 labels (maxLabelsPerTask)
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toHaveLength(3);
          expect(result.data.labels).toEqual(['productivity', 'work', 'documentation']);
        }
      });

      it('should handle structured output with valid labels only', async () => {
        // With structured outputs, enum constraint ensures only valid labels
        const mockResponse = {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: '{"labels": ["productivity", "work"]}',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toEqual(['productivity', 'work']);
        }
      });

      it('should handle empty labels in structured response', async () => {
        const mockResponse = {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: '{"labels": []}',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toEqual([]);
        }
        expect(mockLogger.warn).toHaveBeenCalledWith('Classifier returned no labels', {
          taskId: 'task-123',
          stopReason: 'end_turn',
          contentTypes: ['text'],
          response: '{"labels": []}',
        });
      });

      it('should handle refusal response', async () => {
        const mockResponse = {
          stop_reason: 'refusal',
          content: [
            {
              type: 'text',
              text: 'I cannot classify this task.',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toEqual([]);
          expect(result.data.rawResponse).toBe('Model refused to classify this task');
        }
        expect(mockLogger.warn).toHaveBeenCalledWith(
          'Classification refused by model',
          { taskId: 'task-123' }
        );
      });

      it('should return error for JSON parse error', async () => {
        const mockResponse = {
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: 'not valid json',
            },
          ],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('Classification failed');
        }
      });

      it('should return error for API errors', async () => {
        const apiError = createNetworkError();
        mockBetaMessagesCreate.mockRejectedValue(apiError);

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('Network request failed');
        }

        expect(mockLogger.error).toHaveBeenCalledWith(
          'Classification failed',
          apiError,
          { taskId: 'task-123' }
        );
      });

      it('should read the answer after a leading thinking block', async () => {
        mockBetaMessagesCreate.mockResolvedValue({
          stop_reason: 'end_turn',
          content: [
            { type: 'thinking', thinking: '', signature: 'sig' },
            { type: 'text', text: '{"labels": ["work"]}' },
          ],
        });

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toEqual(['work']);
          expect(result.data.rawResponse).toBe('{"labels": ["work"]}');
        }
      });

      it.each([
        ['only thinking', [{ type: 'thinking', thinking: '', signature: 'sig' }]],
        [
          'a partial answer',
          [
            { type: 'thinking', thinking: '', signature: 'sig' },
            { type: 'text', text: '{"labels": ["wo' },
          ],
        ],
      ])('should return an error when max_tokens leaves %s', async (_name, content) => {
        mockBetaMessagesCreate.mockResolvedValue({ stop_reason: 'max_tokens', content });

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('cut off at max_tokens');
        }
      });

      it('should return an error when the response has no text block', async () => {
        mockBetaMessagesCreate.mockResolvedValue({
          stop_reason: 'end_turn',
          content: [{ type: 'thinking', thinking: '', signature: 'sig' }],
        });

        const result = await classifier.classifyTask(classificationRequest);

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('no text block');
        }
      });

      it('should build comprehensive prompt with all task details', async () => {
        const detailedRequest: ClassificationRequest = {
          taskId: asTaskId('task-456'),
          content: 'Buy groceries for dinner party',
          description: 'Need to get ingredients for Italian cuisine: pasta, tomatoes, cheese',
          availableLabels: ['shopping', 'food', 'social'],
        };

        const mockResponse = {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"labels": ["shopping", "food"]}' }],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        await classifier.classifyTask(detailedRequest);

        const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
        const prompt = callArgs.messages[0].content;

        expect(prompt).toContain('Buy groceries for dinner party');
        expect(prompt).toContain('Need to get ingredients for Italian cuisine');
        expect(prompt).toContain('shopping');
        expect(prompt).toContain('food');
        expect(prompt).toContain('social');
      });

      it('should handle edge case with empty available labels list', async () => {
        const requestWithEmptyLabels: ClassificationRequest = {
          ...classificationRequest,
          availableLabels: [],
        };

        const mockResponse = {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
        };
        mockBetaMessagesCreate.mockResolvedValue(mockResponse);

        const result = await classifier.classifyTask(requestWithEmptyLabels);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.labels).toEqual(['productivity']);
        }
      });
    });

    describe('classifyTasks()', () => {
      it('should classify multiple tasks and return results', async () => {
        const requests: ClassificationRequest[] = [
          {
            taskId: asTaskId('task-1'),
            content: 'Write documentation',
            description: '',
            availableLabels: ['productivity', 'work'],
          },
          {
            taskId: asTaskId('task-2'),
            content: 'Exercise routine',
            description: 'Morning workout',
            availableLabels: ['health', 'personal'],
          },
        ];

        mockBetaMessagesCreate
          .mockResolvedValueOnce({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"labels": ["productivity", "work"]}' }],
          })
          .mockResolvedValueOnce({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"labels": ["health"]}' }],
          });

        const results = await classifier.classifyTasks(requests);

        expect(results).toHaveLength(2);
        expect(results[0]).toEqual({
          taskId: 'task-1',
          labels: ['productivity', 'work'],
          rawResponse: '{"labels": ["productivity", "work"]}',
        });
        expect(results[1]).toEqual({
          taskId: 'task-2',
          labels: ['health'],
          rawResponse: '{"labels": ["health"]}',
        });
      });

      it('should handle individual task failures gracefully', async () => {
        const requests: ClassificationRequest[] = [
          {
            taskId: asTaskId('task-1'),
            content: 'Successful task',
            description: '',
            availableLabels: ['productivity'],
          },
          {
            taskId: asTaskId('task-2'),
            content: 'Failing task',
            description: '',
            availableLabels: ['work'],
          },
        ];

        const apiError = createNetworkError();
        mockBetaMessagesCreate
          .mockResolvedValueOnce({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
          })
          .mockRejectedValueOnce(apiError);

        const results = await classifier.classifyTasks(requests);

        expect(results).toHaveLength(2);
        expect(results[0]).toEqual({
          taskId: 'task-1',
          labels: ['productivity'],
          rawResponse: '{"labels": ["productivity"]}',
        });
        // Failed task returns with error message as rawResponse
        expect(results[1]).toEqual({
          taskId: 'task-2',
          labels: [],
          rawResponse: expect.stringContaining('Network request failed'),
        });
      });

      it('should handle empty request array', async () => {
        const results = await classifier.classifyTasks([]);

        expect(results).toEqual([]);
        expect(mockBetaMessagesCreate).not.toHaveBeenCalled();
      });
    });
  });

  describe('Module Functions', () => {
    beforeEach(() => {
      // Mock successful label loading
      const mockLabels = createMockLabels();
      mockReadFile.mockResolvedValue(
        JSON.stringify({ labels: mockLabels })
      );
    });

    describe('initClassifier()', () => {
      it('should create classifier instance', async () => {
        const result = await initClassifier(config);

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBeInstanceOf(TaskClassifier);
        }
        expect(mockReadFile).toHaveBeenCalledWith(config.labelsPath, 'utf-8');
      });

      it('should return same instance on subsequent calls', async () => {
        const result1 = await initClassifier(config);
        const result2 = await initClassifier(config);

        expect(result1.success).toBe(true);
        expect(result2.success).toBe(true);
        if (result1.success && result2.success) {
          expect(result1.data).toBe(result2.data);
        }
      });
    });

    describe('getClassifier()', () => {
      it('should throw error if not initialized', () => {
        resetClassifier();

        expect(() => {
          getClassifier();
        }).toThrow('Classifier not initialized. Call initClassifier first.');
      });

      it('should return initialized classifier', async () => {
        const initResult = await initClassifier(config);
        expect(initResult.success).toBe(true);

        const retrievedClassifier = getClassifier();

        if (initResult.success) {
          expect(retrievedClassifier).toBe(initResult.data);
        }
      });
    });

    describe('resetClassifier()', () => {
      it('should reset classifier instance', async () => {
        await initClassifier(config);
        resetClassifier();

        expect(() => {
          getClassifier();
        }).toThrow('Classifier not initialized');
      });

      it('should allow reinitialization after reset', async () => {
        await initClassifier(config);
        resetClassifier();

        const result = await initClassifier(config);
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data).toBeInstanceOf(TaskClassifier);
        }
      });
    });
  });

  describe('Prompt Building and Response Parsing', () => {
    let classifier: TaskClassifier;

    beforeEach(async () => {
      const mockLabels = [
        { name: 'productivity', color: 'blue' },
        { name: 'urgent', color: 'red' },
        { name: 'work', color: 'green' },
      ];
      mockReadFile.mockResolvedValue(
        JSON.stringify({ labels: mockLabels })
      );

      classifier = new TaskClassifier(config);
      await classifier.initialize();
    });

    it('should handle special characters in task content', async () => {
      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Task with "quotes" and & special chars <script>',
        description: 'Description with newlines\nand tabs\t',
        availableLabels: ['productivity', 'work'],
      };

      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      await classifier.classifyTask(request);

      const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
      const prompt = callArgs.messages[0].content;

      expect(prompt).toContain('Task with "quotes" and & special chars <script>');
      expect(prompt).toContain('Description with newlines\nand tabs\t');
    });

    it('should handle very long task content', async () => {
      const longContent = 'A'.repeat(10000);
      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: longContent,
        description: '',
        availableLabels: ['productivity'],
      };

      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      await classifier.classifyTask(request);

      const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
      expect(callArgs.messages[0].content).toContain(longContent);
    });

    it('should parse structured JSON responses correctly', async () => {
      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["productivity", "work"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Write API docs',
        description: '',
        availableLabels: ['productivity', 'work', 'documentation'],
      };

      const result = await classifier.classifyTask(request);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.labels).toEqual(['productivity', 'work']);
      }
    });

    it('should include enum constraint in schema', async () => {
      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Urgent documentation',
        description: '',
        availableLabels: ['productivity', 'work', 'urgent'],
      };

      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["productivity", "urgent"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      await classifier.classifyTask(request);

      const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
      expect(callArgs.output_format.schema.properties.labels.items.enum).toEqual([
        'productivity', 'work', 'urgent'
      ]);
    });

    it('should use system prompt for classification guidance', async () => {
      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["productivity"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      const request: ClassificationRequest = {
          taskId: asTaskId('task-123'),
        content: 'Important task',
        description: '',
        availableLabels: ['productivity', 'urgent'],
      };

      await classifier.classifyTask(request);

      const callArgs = mockBetaMessagesCreate.mock.calls[0]![0];
      expect(callArgs.system).toContain('task classification assistant');
      expect(callArgs.system).toContain('1-5 labels');
    });
  });

  describe('Error Recovery and Edge Cases', () => {
    let classifier: TaskClassifier;

    beforeEach(async () => {
      const mockLabels = createMockLabels();
      mockReadFile.mockResolvedValue(
        JSON.stringify({ labels: mockLabels })
      );

      classifier = new TaskClassifier(config);
      await classifier.initialize();
    });

    it('should handle rate limiting with exponential backoff simulation', async () => {
      const rateLimitError = new Error('Rate limit exceeded');
      rateLimitError.name = 'RateLimitError';

      mockBetaMessagesCreate.mockRejectedValueOnce(rateLimitError);

      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Test task',
        description: '',
        availableLabels: ['productivity'],
      };

      const result = await classifier.classifyTask(request);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Rate limit exceeded');
      }
    });

    it('should handle authentication errors', async () => {
      const authError = new Error('Invalid API key');
      authError.name = 'AuthenticationError';

      mockBetaMessagesCreate.mockRejectedValue(authError);

      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Test task',
        description: '',
        availableLabels: ['productivity'],
      };

      const result = await classifier.classifyTask(request);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('Invalid API key');
      }
    });

    it('should handle very large label lists', async () => {
      const manyLabels = Array.from({ length: 1000 }, (_, i) => `label-${i}`);

      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Test with many labels',
        description: '',
        availableLabels: manyLabels,
      };

      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ labels: manyLabels.slice(0, 3) }) }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      const result = await classifier.classifyTask(request);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.labels).toHaveLength(3);
      }
    });

    it('should handle Unicode labels correctly', async () => {
      const unicodeLabels = ['工作', '生产力', '紧急', 'émojis🚀'];

      const request: ClassificationRequest = {
        taskId: asTaskId('task-123'),
        content: 'Unicode test task',
        description: '',
        availableLabels: unicodeLabels,
      };

      const mockResponse = {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"labels": ["工作", "émojis🚀"]}' }],
      };
      mockBetaMessagesCreate.mockResolvedValue(mockResponse);

      const result = await classifier.classifyTask(request);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.labels).toEqual(['工作', 'émojis🚀']);
      }
    });
  });

  describe('optional descriptions and instructions', () => {
    const okResponse = {
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"labels": ["study"]}' }],
    };

    const request = (labels: string[]): ClassificationRequest => ({
      taskId: asTaskId('task-1'),
      content: 'Read chapter 3',
      description: '',
      availableLabels: labels,
    });

    /** Initialise a classifier from a labels file body and return the single API call's arguments. */
    async function classifyWith(fileBody: unknown, labels: string[]) {
      mockReadFile.mockResolvedValue(JSON.stringify(fileBody));
      mockBetaMessagesCreate.mockResolvedValue(okResponse);
      const classifier = new TaskClassifier(config);
      const init = await classifier.initialize();
      expect(init.success).toBe(true);
      await classifier.classifyTask(request(labels));
      expect(mockBetaMessagesCreate).toHaveBeenCalledTimes(1);
      return mockBetaMessagesCreate.mock.calls[0]![0] as {
        system: string;
        messages: [{ content: string }];
        output_format: { schema: { properties: { labels: { items: { enum: string[] } } } } };
      };
    }

    describe('old format (names and colours only)', () => {
      it('keeps the comma-separated list and the unchanged system prompt', async () => {
        const call = await classifyWith(
          { labels: [{ name: 'study', color: 'blue' }, { name: 'work', color: 'red' }] },
          ['study', 'work']
        );

        expect(call.messages[0].content).toBe(
          'Classify this task and assign appropriate labels.\n\n' +
            'Task: Read chapter 3\n\n' +
            'Available labels: study, work'
        );
        expect(call.system).toBe(
          `You are a task classification assistant. Your job is to analyze tasks and assign the most appropriate labels from a predefined taxonomy.

Guidelines:
- Select 1-5 labels that best categorize the task
- Prefer more specific labels over general ones when applicable
- Consider both the task title and description when classifying
- If unsure, choose broader category labels`
        );
      });

      it('treats empty or whitespace-only description and instructions as absent', async () => {
        const call = await classifyWith(
          {
            labels: [
              { name: 'study', color: 'blue', description: '' },
              { name: 'work', color: 'red', description: '   ' },
            ],
            instructions: '  \n ',
          },
          ['study', 'work']
        );

        expect(call.messages[0].content).toContain('Available labels: study, work');
        expect(call.system.endsWith('choose broader category labels')).toBe(true);
      });
    });

    describe('descriptions', () => {
      it('lists labels one per line as "name: description"', async () => {
        const call = await classifyWith(
          {
            labels: [
              { name: 'study', color: 'blue', description: 'Reading to learn' },
              { name: 'work', color: 'red', description: 'Paid job tasks' },
            ],
          },
          ['study', 'work']
        );

        expect(call.messages[0].content).toContain(
          'Available labels:\nstudy: Reading to learn\nwork: Paid job tasks'
        );
        expect(call.messages[0].content).not.toContain('Available labels: study');
      });

      it('lists a label with no description by name only when others have one', async () => {
        const call = await classifyWith(
          {
            labels: [
              { name: 'study', color: 'blue', description: 'Reading to learn' },
              { name: 'work', color: 'red' },
            ],
          },
          ['study', 'work']
        );

        expect(call.messages[0].content).toContain('Available labels:\nstudy: Reading to learn\nwork');
        expect(call.messages[0].content).not.toContain('work:');
      });

      it('collapses newlines inside a description so each label stays on one line', async () => {
        const call = await classifyWith(
          { labels: [{ name: 'study', color: 'blue', description: 'Reading\n  to   learn' }] },
          ['study']
        );

        expect(call.messages[0].content).toContain('Available labels:\nstudy: Reading to learn');
      });

      it('shows descriptions only for the labels in the request', async () => {
        const call = await classifyWith(
          {
            labels: [
              { name: 'study', color: 'blue', description: 'Reading to learn' },
              { name: 'work', color: 'red', description: 'Paid job tasks' },
            ],
          },
          ['study']
        );

        expect(call.messages[0].content).toContain('study: Reading to learn');
        expect(call.messages[0].content).not.toContain('Paid job tasks');
      });

      it('still constrains the output schema to the label names alone', async () => {
        const call = await classifyWith(
          {
            labels: [
              { name: 'study', color: 'blue', description: 'Reading to learn' },
              { name: 'work', color: 'red', description: 'Paid job tasks' },
            ],
          },
          ['study', 'work']
        );

        expect(call.output_format.schema.properties.labels.items.enum).toEqual(['study', 'work']);
      });
    });

    describe('instructions', () => {
      it('appends instructions to the system prompt after the built-in guidelines', async () => {
        const call = await classifyWith(
          {
            labels: [{ name: 'study', color: 'blue' }],
            instructions: 'Always add the root label with a shared word.',
          },
          ['study']
        );

        const guidelines = call.system.indexOf('If unsure, choose broader category labels');
        const extra = call.system.indexOf('Always add the root label with a shared word.');
        expect(guidelines).toBeGreaterThan(-1);
        expect(extra).toBeGreaterThan(guidelines);
        expect(call.system.endsWith('Always add the root label with a shared word.')).toBe(true);
      });

      it('does not put instructions in the user prompt', async () => {
        const call = await classifyWith(
          { labels: [{ name: 'study', color: 'blue' }], instructions: 'UNIQUE-RULE' },
          ['study']
        );

        expect(call.messages[0].content).not.toContain('UNIQUE-RULE');
      });

      it('picks up new descriptions and instructions after reloadLabels()', async () => {
        mockReadFile.mockResolvedValue(JSON.stringify({ labels: [{ name: 'a', color: 'red' }] }));
        mockBetaMessagesCreate.mockResolvedValue(okResponse);
        const classifier = new TaskClassifier(config);
        await classifier.initialize();

        mockReadFile.mockResolvedValue(
          JSON.stringify({
            labels: [{ name: 'a', color: 'red', description: 'Alpha' }],
            instructions: 'NEW-RULE',
          })
        );
        await classifier.reloadLabels();
        await classifier.classifyTask(request(['a']));

        const call = mockBetaMessagesCreate.mock.calls[0]![0] as {
          system: string;
          messages: [{ content: string }];
        };
        expect(call.system).toContain('NEW-RULE');
        expect(call.messages[0].content).toContain('a: Alpha');
      });
    });

    describe('loadLabels() with the new fields', () => {
      it('still returns plain names when descriptions and instructions are present', async () => {
        mockReadFile.mockResolvedValue(
          JSON.stringify({
            labels: [{ name: 'study', color: 'blue', description: 'Reading to learn' }],
            instructions: 'Be concise.',
          })
        );

        const result = await loadLabels('/path/to/labels.json');

        expect(result).toEqual({ success: true, data: ['study'] });
      });
    });

    describe('malformed fields', () => {
      const malformed: [string, unknown][] = [
        ['a numeric description', { labels: [{ name: 'a', description: 5 }] }],
        ['a null description', { labels: [{ name: 'a', description: null }] }],
        ['an array description', { labels: [{ name: 'a', description: ['x'] }] }],
        ['a numeric instructions value', { labels: [{ name: 'a' }], instructions: 7 }],
        ['a null instructions value', { labels: [{ name: 'a' }], instructions: null }],
        ['an object instructions value', { labels: [{ name: 'a' }], instructions: { text: 'x' } }],
        ['a bad description on one of several labels', {
          labels: [{ name: 'a', description: 'ok' }, { name: 'b', description: false }],
        }],
      ];

      it.each(malformed)('rejects %s', async (_title, body) => {
        mockReadFile.mockResolvedValue(JSON.stringify(body));

        const result = await loadLabels('/path/to/labels.json');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('Invalid labels file');
        }
      });

      it('fails initialize() so the service does not start with a broken file', async () => {
        mockReadFile.mockResolvedValue(
          JSON.stringify({ labels: [{ name: 'a' }], instructions: 7 })
        );

        const result = await new TaskClassifier(config).initialize();

        expect(result.success).toBe(false);
      });

      it('names the optional fields in the error message', async () => {
        mockReadFile.mockResolvedValue(JSON.stringify({ labels: [{ name: 'a' }], instructions: 7 }));

        const result = await loadLabels('/path/to/labels.json');

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error).toContain('"description"?: string');
          expect(result.error).toContain('"instructions"?: string');
        }
      });
    });
  });
});
