const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const mongoose = require('mongoose');
const User = require('../../../models/User');
const Rider = require('../../../models/Rider');
const Restaurant = require('../../../models/Restaurant');
const RiderLocation = require('../../../models/RiderLocation');
const { generateToken } = require('../../utils/generateToken');

const MAX_ACTORS = 500;
const MAX_RIDERS = 100;
const MAX_RESTAURANTS = 50;
const MAX_CUSTOMERS = 500;
const MAX_RIDER_CAPACITY = 20;
const LOCATION_TTL_MS = 24 * 60 * 60 * 1000;
const restaurantIdSchema = z.string().regex(/^[a-f\d]{24}$/i, 'Must be a valid ID');

function createEvaluationMenuItems() {
  return [
    {
      _id: new mongoose.Types.ObjectId(),
      name: 'Tomato Live Simulator Meal',
      price: 10,
      isAvailable: true,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      name: 'Evaluation Side',
      price: 4.5,
      isAvailable: true,
    },
  ];
}

const requestSchema = z
  .object({
    riders: z.number().int().min(0).max(MAX_RIDERS),
    restaurants: z.number().int().min(0).max(MAX_RESTAURANTS),
    customers: z.number().int().min(0).max(MAX_CUSTOMERS),
    run_id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
      .default('default'),
    near: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .strict(),
    rider_capacity: z.number().int().min(1).max(MAX_RIDER_CAPACITY),
  })
  .strict()
  .refine(
    ({ riders, restaurants, customers }) =>
      riders + restaurants + customers <= MAX_ACTORS,
    {
      message: `The combined actor count cannot exceed ${MAX_ACTORS}`,
      path: ['riders'],
    },
  );

function validationError(res, error) {
  return res.status(400).json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request data is invalid',
      details: error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    },
  });
}

function requireEvalEnabled(req, res, next) {
  if (process.env.ENABLE_EVAL_ENDPOINT !== 'true') {
    return res.status(503).json({
      error: {
        code: 'EVAL_ENDPOINT_UNAVAILABLE',
        message: 'The evaluation endpoint is unavailable',
      },
    });
  }
  return next();
}

async function ensureEvaluationMenu(restaurant) {
  if (restaurant.menuItems.some((item) => item.isAvailable)) {
    return restaurant;
  }

  const updatedRestaurant = await Restaurant.findOneAndUpdate(
    {
      _id: restaurant._id,
      menuItems: { $not: { $elemMatch: { isAvailable: true } } },
    },
    { $push: { menuItems: { $each: createEvaluationMenuItems() } } },
    { new: true, runValidators: true },
  );
  if (updatedRestaurant) {
    return updatedRestaurant;
  }

  const currentRestaurant = await Restaurant.findById(restaurant._id);
  if (!currentRestaurant) {
    throw new Error('Evaluation restaurant disappeared while creating its menu');
  }
  return currentRestaurant;
}

async function getRestaurantMenu(req, res, next) {
  const parsedId = restaurantIdSchema.safeParse(req.params.id);
  if (!parsedId.success) {
    return validationError(res, parsedId.error);
  }

  try {
    const restaurant = await Restaurant.findOne({
      _id: parsedId.data,
      isActive: true,
    }).select('name menuItems');
    if (!restaurant) {
      return res.status(404).json({
        error: {
          code: 'RESTAURANT_NOT_FOUND',
          message: 'Restaurant was not found or is inactive',
        },
      });
    }

    return res.status(200).json({
      data: {
        restaurant: {
          id: String(restaurant._id),
          name: restaurant.name,
          menuItems: restaurant.menuItems.map((item) => ({
            id: String(item._id),
            name: item.name,
            price: item.price,
            isAvailable: item.isAvailable,
          })),
        },
      },
    });
  } catch (error) {
    return next(error);
  }
}

function duplicateKey(error) {
  return error && error.code === 11000;
}

async function findOrCreateUser(role, index, passwordHash, runId) {
  const runPrefix = runId === 'default' ? '' : `${runId}-`;
  const namePrefix = runId === 'default' ? '' : `${runId} `;
  const email = `eval-${runPrefix}${role}-${index}@actors.invalid`;
  const name = `Evaluation ${namePrefix}${role} ${index}`;

  try {
    return await User.findOneAndUpdate(
      { email, role },
      {
        $setOnInsert: {
          email,
          name,
          password: passwordHash,
          role,
        },
      },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (!duplicateKey(error)) {
      throw error;
    }

    const existingUser = await User.findOne({ email });
    if (existingUser && existingUser.role === role) {
      return existingUser;
    }
    const conflict = new Error('An evaluation actor email is already in use');
    conflict.name = 'EvalActorConflictError';
    throw conflict;
  }
}

async function findOrCreateProfile(Model, filter, update) {
  try {
    return await Model.findOneAndUpdate(filter, update, {
      new: true,
      upsert: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    });
  } catch (error) {
    if (!duplicateKey(error)) {
      throw error;
    }
    const profile = await Model.findOne(filter);
    if (profile) {
      return profile;
    }
    throw error;
  }
}

async function mapInBatches(items, batchSize, callback) {
  const results = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    results.push(
      ...(await Promise.all(
        batch.map((item, index) => callback(item, start + index)),
      )),
    );
  }
  return results;
}

async function createActors(req, res, next) {
  const parsed = requestSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }

  try {
    const {
      riders,
      restaurants,
      customers,
      near,
      rider_capacity: capacity,
      run_id: runId,
    } =
      parsed.data;
    const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 12);

    const riderUsers = await mapInBatches(
      Array.from({ length: riders }, (_, index) => index + 1),
      25,
      (index) => findOrCreateUser('rider', index, passwordHash, runId),
    );
    const restaurantUsers = await mapInBatches(
      Array.from({ length: restaurants }, (_, index) => index + 1),
      25,
      (index) => findOrCreateUser('restaurant', index, passwordHash, runId),
    );
    const customerUsers = await mapInBatches(
      Array.from({ length: customers }, (_, index) => index + 1),
      25,
      (index) => findOrCreateUser('customer', index, passwordHash, runId),
    );

    const ridersWithProfiles = await mapInBatches(riderUsers, 25, async (user) => {
      const rider = await findOrCreateProfile(
        Rider,
        { userId: user._id },
        {
          $set: { capacity, isActive: true },
          $setOnInsert: { userId: user._id },
        },
      );
      await findOrCreateProfile(
        RiderLocation,
        { riderId: rider._id },
        {
          $set: {
            location: { type: 'Point', coordinates: [near.lng, near.lat] },
            lastSeenAt: new Date(),
            expireAt: new Date(Date.now() + LOCATION_TTL_MS),
          },
          $setOnInsert: { riderId: rider._id },
        },
      );
      return { user, rider };
    });

    const restaurantsWithProfiles = await mapInBatches(
      restaurantUsers,
      25,
      async (user, index) => {
        const restaurant = await findOrCreateProfile(
          Restaurant,
          { userId: user._id },
          {
            $set: {
              name: `Evaluation Restaurant ${index + 1}`,
              address: 'Evaluation location',
              location: { type: 'Point', coordinates: [near.lng, near.lat] },
              isActive: true,
            },
            $setOnInsert: {
              userId: user._id,
              menuItems: createEvaluationMenuItems(),
            },
          },
        );
        const restaurantWithMenu = await ensureEvaluationMenu(restaurant);
        return { user, restaurant: restaurantWithMenu, index: index + 1 };
      },
    );

    return res.status(200).json({
      riders: ridersWithProfiles.map(({ user, rider }) => ({
        id: String(rider._id),
        token: generateToken(user),
        capacity,
      })),
      restaurants: restaurantsWithProfiles.map(({ user, restaurant }) => ({
        id: String(restaurant._id),
        token: generateToken(user),
      })),
      customers: customerUsers.map((user) => ({
        id: String(user._id),
        token: generateToken(user),
      })),
    });
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  createActors,
  getRestaurantMenu,
  mapInBatches,
  requireEvalEnabled,
};
