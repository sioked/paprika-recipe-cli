/**
 * Paprika API Client
 *
 * REST client for Paprika Recipe Manager cloud sync API.
 */

import { gunzipSync, gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import type {
  PaprikaConfig,
  Recipe,
  RecipeStub,
  Meal,
  MealInput,
  GroceryItem,
  GroceryItemInput,
  PantryItem,
  PantryItemInput,
  Category,
  ApiResponse,
} from "./types.js";

const BASE_URL = "https://www.paprikaapp.com/api/v2";
const LOGIN_URL = "https://www.paprikaapp.com/api/v1/account/login/";

interface LoginResponse {
  result: {
    token: string;
  };
  error?: {
    code: number;
    message: string;
  };
}

export class PaprikaClient {
  private email: string;
  private password: string;
  private token: string | null = null;

  constructor(config: PaprikaConfig) {
    this.email = config.email;
    this.password = config.password;
    this.token = config.token ?? null;
  }

  /**
   * Login to get JWT token
   */
  async login(): Promise<string> {
    if (this.token) {
      return this.token;
    }

    const response = await fetch(LOGIN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `email=${encodeURIComponent(this.email)}&password=${encodeURIComponent(this.password)}`,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Login failed (${response.status}): ${text}`);
    }

    const data = (await response.json()) as LoginResponse;

    if (data.error) {
      throw new Error(`Login error: ${data.error.message}`);
    }

    this.token = data.result.token;
    return this.token;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    // Ensure we have a token
    const token = await this.login();

    const url = `${BASE_URL}${endpoint}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(options.headers as Record<string, string> | undefined),
    };

    const response = await fetch(url, {
      ...options,
      headers,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`API error ${response.status}: ${text}`);
    }

    // Paprika returns gzip-compressed JSON
    const buffer = await response.arrayBuffer();
    let data: string;

    try {
      // Try to decompress gzip
      const decompressed = gunzipSync(Buffer.from(buffer));
      data = decompressed.toString("utf-8");
    } catch {
      // If not gzipped, use as-is
      data = Buffer.from(buffer).toString("utf-8");
    }

    const parsed = JSON.parse(data) as ApiResponse<T>;

    if (parsed.error) {
      throw new Error(`Paprika API error: ${parsed.error.message}`);
    }

    return parsed.result;
  }

  /**
   * Generate a new UID in Paprika format (uppercase UUID)
   */
  static generateUid(): string {
    return randomUUID().toUpperCase();
  }

  /**
   * Calculate a hash for a data object (used for sync)
   */
  private static calculateHash(data: Record<string, unknown>): string {
    const copy = { ...data };
    delete copy.hash;
    return createHash("sha256")
      .update(JSON.stringify(copy, Object.keys(copy).sort()))
      .digest("hex");
  }

  /**
   * POST a sync object to a collection endpoint.
   * Paprika expects gzip-compressed JSON array as multipart file upload.
   * For recipes, use the individual endpoint /sync/recipe/{uid}/ with a single object.
   * For groceries/meals, use the collection endpoint /sync/groceries/ or /sync/meals/ with an array.
   */
  private async syncUpload<T>(
    endpoint: string,
    data: Record<string, unknown> | Record<string, unknown>[],
    { asArray = true }: { asArray?: boolean } = {}
  ): Promise<T> {
    const token = await this.login();
    const url = `${BASE_URL}${endpoint}`;

    const payload = asArray && !Array.isArray(data) ? [data] : data;
    const gzipped = gzipSync(Buffer.from(JSON.stringify(payload), "utf-8"));

    // Build multipart form data
    const boundary = `----PaprikaCLI${Date.now()}`;
    const parts: Buffer[] = [];

    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="data"; filename="data.gz"\r\nContent-Type: application/gzip\r\n\r\n`
      )
    );
    parts.push(gzipped);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`API error ${response.status}: ${text}`);
    }

    const buffer = await response.arrayBuffer();
    let responseData: string;

    try {
      const decompressed = gunzipSync(Buffer.from(buffer));
      responseData = decompressed.toString("utf-8");
    } catch {
      responseData = Buffer.from(buffer).toString("utf-8");
    }

    const parsed = JSON.parse(responseData) as ApiResponse<T>;

    if (parsed.error) {
      throw new Error(`Paprika API error: ${parsed.error.message}`);
    }

    return parsed.result;
  }

  /**
   * Notify Paprika apps that changes have occurred (triggers sync)
   */
  async notify(): Promise<void> {
    const token = await this.login();
    const url = `${BASE_URL}/sync/notify/`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Notify failed (${response.status}): ${text}`);
    }
  }

  /**
   * Get list of all recipe stubs (uid + hash only)
   */
  async getRecipeList(): Promise<RecipeStub[]> {
    return this.request<RecipeStub[]>("/sync/recipes/");
  }

  /**
   * Get full recipe by UID
   */
  async getRecipe(uid: string): Promise<Recipe> {
    return this.request<Recipe>(`/sync/recipe/${uid}/`);
  }

  /**
   * Get all recipes with full details
   */
  async getAllRecipes(): Promise<Recipe[]> {
    const stubs = await this.getRecipeList();
    const recipes: Recipe[] = [];

    // Fetch in batches to avoid rate limiting
    const batchSize = 5;
    for (let i = 0; i < stubs.length; i += batchSize) {
      const batch = stubs.slice(i, i + batchSize);
      const batchRecipes = await Promise.all(
        batch.map((stub) => this.getRecipe(stub.uid))
      );
      recipes.push(...batchRecipes);

      // Small delay between batches to avoid rate limiting
      if (i + batchSize < stubs.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    return recipes;
  }

  /**
   * Get all meals
   */
  async getMeals(): Promise<Meal[]> {
    return this.request<Meal[]>("/sync/meals/");
  }

  /**
   * Get all grocery items
   */
  async getGroceries(): Promise<GroceryItem[]> {
    return this.request<GroceryItem[]>("/sync/groceries/");
  }

  /**
   * Get all categories
   */
  async getCategories(): Promise<Category[]> {
    return this.request<Category[]>("/sync/categories/");
  }

  /**
   * Get all pantry items
   */
  async getPantry(): Promise<PantryItem[]> {
    return this.request<PantryItem[]>("/sync/pantry/");
  }

  /**
   * Add a new pantry item
   */
  async addPantryItem(input: PantryItemInput): Promise<boolean> {
    const uid = PaprikaClient.generateUid();

    let aisleUid = "";
    if (input.aisle) {
      const existing = await this.getPantry();
      const lowerAisle = input.aisle.toLowerCase();
      const match = existing.find(
        (i) => i.aisle.toLowerCase() === lowerAisle && i.aisle_uid
      );
      if (match) {
        aisleUid = match.aisle_uid;
      }
    }

    const item: Record<string, unknown> = {
      uid,
      ingredient: input.ingredient,
      aisle: input.aisle ?? "",
      aisle_uid: aisleUid,
      quantity: input.quantity ?? "",
      in_stock: true,
      purchase_date: new Date().toISOString().split("T")[0] + " 00:00:00",
      expiration_date: null,
      has_expiration: false,
      location_uid: null,
      notes: null,
    };
    item.hash = PaprikaClient.calculateHash(item);
    const result = await this.syncUpload<boolean>("/sync/pantry/", item);
    await this.notify();
    return result;
  }

  /**
   * Update a pantry item
   */
  async updatePantryItem(item: PantryItem): Promise<boolean> {
    const data = { ...item } as Record<string, unknown>;
    data.hash = PaprikaClient.calculateHash(data);
    const result = await this.syncUpload<boolean>("/sync/pantry/", data);
    await this.notify();
    return result;
  }

  /**
   * Search recipes by name (local filter after fetching all)
   */
  async searchRecipes(query: string): Promise<Recipe[]> {
    const recipes = await this.getAllRecipes();
    const lowerQuery = query.toLowerCase();
    return recipes.filter(
      (r) =>
        r.name.toLowerCase().includes(lowerQuery) ||
        r.description.toLowerCase().includes(lowerQuery)
    );
  }

  /**
   * Get recipe by exact or partial name match
   */
  async findRecipeByName(name: string): Promise<Recipe | null> {
    const recipes = await this.getAllRecipes();
    const lowerName = name.toLowerCase();

    // Try exact match first
    const exact = recipes.find((r) => r.name.toLowerCase() === lowerName);
    if (exact) return exact;

    // Then try partial match
    const partial = recipes.find((r) =>
      r.name.toLowerCase().includes(lowerName)
    );
    return partial ?? null;
  }

  // ============================================
  // Write Operations
  // ============================================

  /**
   * Update a grocery item (e.g., mark as purchased)
   */
  async updateGroceryItem(item: GroceryItem): Promise<boolean> {
    const data = { ...item } as Record<string, unknown>;
    data.hash = PaprikaClient.calculateHash(data);
    const result = await this.syncUpload<boolean>(
      "/sync/groceries/",
      data
    );
    await this.notify();
    return result;
  }

  /**
   * Add a new grocery item.
   * Automatically resolves aisle name to aisle_uid by looking up existing grocery items.
   */
  async addGroceryItem(input: GroceryItemInput): Promise<boolean> {
    const uid = PaprikaClient.generateUid();

    // Resolve aisle_uid from aisle name if provided
    let aisleUid = "";
    if (input.aisle) {
      const existing = await this.getGroceries();
      const lowerAisle = input.aisle.toLowerCase();
      const match = existing.find(
        (i) => i.aisle.toLowerCase() === lowerAisle && i.aisle_uid
      );
      if (match) {
        aisleUid = match.aisle_uid;
      }
    }

    const item: Record<string, unknown> = {
      uid,
      name: input.quantity ? `${input.quantity} ${input.name}` : input.name,
      ingredient: input.ingredient ?? input.name,
      recipe_uid: null,
      recipe: null,
      aisle: input.aisle ?? "",
      aisle_uid: aisleUid,
      quantity: input.quantity ?? "",
      purchased: false,
      order_flag: 0,
      instruction: input.instruction ?? "",
      separate: false,
      list_uid: input.list_uid ?? "",
    };
    item.hash = PaprikaClient.calculateHash(item);
    const result = await this.syncUpload<boolean>(
      "/sync/groceries/",
      item
    );
    await this.notify();
    return result;
  }

  /**
   * Add a meal to the meal plan
   */
  async addMeal(input: MealInput): Promise<boolean> {
    const uid = PaprikaClient.generateUid();
    const meal: Record<string, unknown> = {
      uid,
      name: input.name,
      date: input.date,
      type: input.type,
      recipe_uid: input.recipe_uid ?? null,
      order_flag: 0,
    };
    meal.hash = PaprikaClient.calculateHash(meal);
    const result = await this.syncUpload<boolean>(
      "/sync/meals/",
      meal
    );
    await this.notify();
    return result;
  }

  /**
   * Upload/update a recipe
   */
  async uploadRecipe(recipe: Recipe): Promise<boolean> {
    const data = { ...recipe } as Record<string, unknown>;
    data.hash = PaprikaClient.calculateHash(data);
    const result = await this.syncUpload<boolean>(
      `/sync/recipe/${recipe.uid}/`,
      data,
      { asArray: false }
    );
    await this.notify();
    return result;
  }
}
