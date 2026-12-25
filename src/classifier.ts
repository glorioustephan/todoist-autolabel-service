/**
 * Claude AI classifier for Todoist Autolabel Service
 * Uses Structured Outputs for guaranteed valid JSON responses
 */

import Anthropic from '@anthropic-ai/sdk';
import { promises as fs } from 'fs';
import type {
  Config,
  LabelsConfig,
  ClassificationResult,
  ClassificationRequest,
  Result,
} from './types.js';
import { ok, err } from './types.js';
import { getLogger } from './logger.js';

// Structured Outputs beta header
const STRUCTURED_OUTPUTS_BETA = 'structured-outputs-2025-11-13';

// Newer models (Haiku 5.5 and later) think by default, and thinking tokens
// count toward this limit, so it needs far more room than the short JSON answer.
const MAX_OUTPUT_TOKENS = 16000;

/**
 * Load label names from the labels.json file asynchronously
 */
export async function loadLabels(labelsPath: string): Promise<Result<readonly string[], string>> {
  const result = await loadLabelsConfig(labelsPath);
  if (!result.success) {
    return err(result.error);
  }
  return ok(result.data.labels.map((l) => l.name));
}

/**
 * Load the full labels file (names, optional descriptions, optional instructions)
 */
export async function loadLabelsConfig(labelsPath: string): Promise<Result<LabelsConfig, string>> {
  const logger = getLogger();

  try {
    const content = await fs.readFile(labelsPath, 'utf-8');
    const config: unknown = JSON.parse(content);

    // Type guard for LabelsConfig
    if (!isLabelsConfig(config)) {
      return err(
        `Invalid labels file at ${labelsPath}: expected { "labels": [{ "name": string, "color"?: string, "description"?: string }, ...], "instructions"?: string }`
      );
    }

    logger.debug(`Loaded ${config.labels.length} labels from ${labelsPath}`);

    return ok(config);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return err(
        `No labels file found at ${labelsPath}.\n` +
          `  Provide one of:\n` +
          `    - a labels.json in the current directory\n` +
          `    - --labels <path> on the command line\n` +
          `    - LABELS_PATH=<path> in the environment\n` +
          `  Or scaffold one with: npx todoist-autolabel init`
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to load labels', error, { labelsPath });
    return err(`Failed to load labels from ${labelsPath}: ${message}`);
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Type guard for LabelsConfig
 */
export function isLabelsConfig(value: unknown): value is LabelsConfig {
  if (typeof value !== 'object' || value === null || !('labels' in value)) {
    return false;
  }
  const { labels, instructions } = value as { labels: unknown; instructions?: unknown };

  // `instructions` is optional, but must be a string when present.
  if (instructions !== undefined && typeof instructions !== 'string') {
    return false;
  }

  return (
    Array.isArray(labels) &&
    labels.every((label: unknown) => {
      if (typeof label !== 'object' || label === null) return false;
      const { name, description } = label as { name?: unknown; description?: unknown };
      // `description` is optional, but must be a string when present.
      return typeof name === 'string' && (description === undefined || typeof description === 'string');
    })
  );
}

/**
 * Build the classification system prompt.
 * Optional `instructions` from the labels file follow the built-in guidelines.
 */
function buildSystemPrompt(instructions?: string): string {
  const base = `You are a task classification assistant. Your job is to analyze tasks and assign the most appropriate labels from a predefined taxonomy.

Guidelines:
- Select 1-5 labels that best categorize the task
- Prefer more specific labels over general ones when applicable
- Consider both the task title and description when classifying
- If unsure, choose broader category labels`;

  const extra = instructions?.trim();
  return extra ? `${base}\n\n${extra}` : base;
}

/** Collapse whitespace so a multi-line description cannot break the one-label-per-line list. */
function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Format the label list for the prompt.
 * Without any description this is the original comma-separated list. With at
 * least one description it is one `name: description` line per label.
 */
function formatLabels(
  availableLabels: string[],
  descriptions: ReadonlyMap<string, string>
): string {
  const hasDescriptions = availableLabels.some((name) => descriptions.has(name));
  if (!hasDescriptions) {
    return `Available labels: ${availableLabels.join(', ')}`;
  }

  const lines = availableLabels.map((name) => {
    const description = descriptions.get(name);
    return description ? `${name}: ${description}` : name;
  });
  return `Available labels:\n${lines.join('\n')}`;
}

/**
 * Build the classification user prompt
 */
function buildUserPrompt(
  taskContent: string,
  taskDescription: string,
  availableLabels: string[],
  descriptions: ReadonlyMap<string, string> = new Map()
): string {
  let prompt = `Classify this task and assign appropriate labels.

Task: ${taskContent}`;

  if (taskDescription) {
    prompt += `\nDescription: ${taskDescription}`;
  }

  prompt += `\n\n${formatLabels(availableLabels, descriptions)}`;

  return prompt;
}

/**
 * Build the JSON schema for structured output.
 * `minItems: 1` stops the model from answering with an empty list, which the
 * sync loop counts as a failed attempt. The API accepts only 0 or 1 here.
 */
function buildOutputSchema(availableLabels: string[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      labels: {
        type: 'array',
        items: {
          type: 'string',
          enum: availableLabels,
        },
        minItems: 1,
        description: 'Array of label names that best categorize this task',
      },
    },
    required: ['labels'],
    additionalProperties: false,
  };
}

/**
 * Response type from structured output
 */
interface ClassificationResponse {
  labels: string[];
}

/**
 * Task classifier using Claude AI with Structured Outputs
 */
export class TaskClassifier {
  private client: Anthropic;
  private config: Config;
  private availableLabels: readonly string[] = [];
  /** name -> single-line description, only for labels that have a non-empty one */
  private labelDescriptions: ReadonlyMap<string, string> = new Map();
  private instructions: string | undefined;
  private isInitialized = false;

  constructor(config: Config) {
    this.config = config;
    this.client = new Anthropic({
      apiKey: config.anthropicApiKey,
    });
  }

  /**
   * Initialize the classifier by loading labels
   */
  async initialize(): Promise<Result<void, string>> {
    if (this.isInitialized) {
      return ok(undefined);
    }

    const labelsResult = await loadLabelsConfig(this.config.labelsPath);
    if (!labelsResult.success) {
      return err(labelsResult.error);
    }

    const { labels, instructions } = labelsResult.data;
    const descriptions = new Map<string, string>();
    for (const label of labels) {
      const description = label.description ? singleLine(label.description) : '';
      if (description) {
        descriptions.set(label.name, description);
      }
    }

    this.availableLabels = labels.map((l) => l.name);
    this.labelDescriptions = descriptions;
    this.instructions = instructions;
    this.isInitialized = true;
    return ok(undefined);
  }

  /**
   * Ensure the classifier is initialized
   */
  private async ensureInitialized(): Promise<Result<void, string>> {
    if (!this.isInitialized) {
      return await this.initialize();
    }
    return ok(undefined);
  }

  /**
   * Get available labels
   */
  getAvailableLabels(): readonly string[] {
    return this.availableLabels;
  }

  /**
   * Reload labels from file
   */
  async reloadLabels(): Promise<Result<void, string>> {
    this.isInitialized = false;
    return await this.initialize();
  }

  /**
   * Classify a task using Structured Outputs
   */
  async classifyTask(request: ClassificationRequest): Promise<Result<ClassificationResult, string>> {
    const logger = getLogger();

    const initResult = await this.ensureInitialized();
    if (!initResult.success) {
      return err(`Classifier not initialized: ${initResult.error}`);
    }

    const labelsToUse = request.availableLabels.length > 0
      ? request.availableLabels
      : this.availableLabels;

    try {
      logger.debug('Classifying task', { taskId: request.taskId, content: request.content });

      // Use beta API with structured outputs for guaranteed valid JSON
      const message = await this.client.beta.messages.create({
        model: this.config.anthropicModel,
        max_tokens: MAX_OUTPUT_TOKENS,
        betas: [STRUCTURED_OUTPUTS_BETA],
        system: buildSystemPrompt(this.instructions),
        messages: [
          {
            role: 'user',
            content: buildUserPrompt(
              request.content,
              request.description,
              [...labelsToUse],
              this.labelDescriptions
            ),
          },
        ],
        output_format: {
          type: 'json_schema',
          schema: buildOutputSchema([...labelsToUse]),
        },
      });

      // Check for refusal
      if (message.stop_reason === 'refusal') {
        logger.warn('Classification refused by model', { taskId: request.taskId });
        return ok({
          taskId: request.taskId,
          labels: [],
          rawResponse: 'Model refused to classify this task',
        });
      }

      if (message.stop_reason === 'max_tokens') {
        throw new Error(`Response was cut off at max_tokens (${MAX_OUTPUT_TOKENS})`);
      }

      // The JSON answer is in the text block, which can follow a thinking block
      const textBlock = message.content.find((block) => block.type === 'text');
      if (!textBlock) {
        const types = message.content.map((block) => block.type).join(', ') || 'none';
        throw new Error(`Response had no text block (content types: ${types})`);
      }
      const responseText = textBlock.text;

      const parsed: ClassificationResponse = JSON.parse(responseText);

      // Limit to configured max labels
      const labels = parsed.labels.slice(0, this.config.maxLabelsPerTask);

      if (labels.length === 0) {
        logger.warn('Classifier returned no labels', {
          taskId: request.taskId,
          stopReason: message.stop_reason,
          contentTypes: message.content.map((block) => block.type),
          response: responseText,
        });
      }

      logger.debug('Classification result', {
        taskId: request.taskId,
        labels,
      });

      return ok({
        taskId: request.taskId,
        labels,
        rawResponse: responseText,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Classification failed', error, { taskId: request.taskId });
      return err(`Classification failed: ${message}`);
    }
  }

  /**
   * Classify multiple tasks using functional composition
   */
  async classifyTasks(requests: readonly ClassificationRequest[]): Promise<readonly ClassificationResult[]> {
    const classifyWithFallback = async (request: ClassificationRequest): Promise<ClassificationResult> => {
      const result = await this.classifyTask(request);

      if (result.success) {
        return result.data;
      }

      // Return fallback result on error
      return {
        taskId: request.taskId,
        labels: [],
        rawResponse: result.error,
      };
    };

    return Promise.all(requests.map(classifyWithFallback));
  }
}

/**
 * Singleton classifier instance
 */
let classifierInstance: TaskClassifier | null = null;

/**
 * Initialize the classifier
 */
export async function initClassifier(config: Config): Promise<Result<TaskClassifier, string>> {
  if (!classifierInstance) {
    classifierInstance = new TaskClassifier(config);
  }

  const initResult = await classifierInstance.initialize();
  if (!initResult.success) {
    return err(initResult.error);
  }

  return ok(classifierInstance);
}

/**
 * Get the classifier instance
 */
export function getClassifier(): TaskClassifier {
  if (!classifierInstance) {
    throw new Error('Classifier not initialized. Call initClassifier first.');
  }
  return classifierInstance;
}

/**
 * Reset the classifier instance (for testing)
 */
export function resetClassifier(): void {
  classifierInstance = null;
}
