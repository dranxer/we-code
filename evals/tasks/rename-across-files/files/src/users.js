const users = new Map([[1, { id: 1, name: "Ana" }]]);

export function getUser(id) {
  return users.get(id);
}
