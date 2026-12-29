let ready = false;
let redisRequired = false;
let redisReady = false;

export function setApplicationReady(value: boolean): void {
  ready = value;
}

export function setRedisRequired(value: boolean): void {
  redisRequired = value;
}

export function setRedisReady(value: boolean): void {
  redisReady = value;
}

export function isApplicationReady(): boolean {
  return ready && (!redisRequired || redisReady);
}
