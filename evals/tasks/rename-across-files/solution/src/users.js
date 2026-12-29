const users = new Map([[1, { id: 1, name: "Ana" }]]);

export function findUserById(id) {
  return users.get(id);
}
