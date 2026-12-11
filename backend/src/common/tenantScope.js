import { AppError } from '../utils/appError.js';
import { HTTP_STATUS } from './httpStatuses.js';

/** Every shop query needs an owner. Without one it must fail instead of reading all shops. */
export const requireUserId = (userId) => {
  if (!userId) {
    throw new AppError('Authentication required.', HTTP_STATUS.UNAUTHORIZED);
  }
  return userId;
};

/** Aggregation stage for use after a $lookup: drops joined records of other shops. */
export const keepSameTenant = (field, userObjId) => ({
  $addFields: {
    [field]: { $filter: { input: `$${field}`, as: 'joined', cond: { $eq: ['$$joined.userId', userObjId] } } },
  },
});
