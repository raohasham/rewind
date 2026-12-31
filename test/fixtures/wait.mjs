import express from 'express';
export default express().use(() => {
  setInterval(() => {}, 1000);
});
